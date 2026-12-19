const defaultDb = require('../config/database');
const getModels = (req) => req?.db || (req?.app && req?.app.get('models')) || defaultDb;
const crypto = require('crypto');
const axios = require('axios');

// Haversine distance in METERS between two lat/lng coordinates
const getDistanceMeters = (lat1, lon1, lat2, lon2) => {
  const R = 6371e3; // Earth radius in meters
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

// Filter out low-quality satellite drift points (accuracy > 75m)
const filterGPSAccuracy = (points, maxAccuracyMeters = 75) => {
  if (!points || points.length === 0) return [];
  const valid = points.filter(p => {
    const lat = parseFloat(p.lat ?? p.latitude);
    const lng = parseFloat(p.lng ?? p.longitude);
    if (isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) return false;
    const acc = p.accuracy !== undefined && p.accuracy !== null ? parseFloat(p.accuracy) : 10;
    return acc <= maxAccuracyMeters;
  });

  // Fallback: If ALL points were discarded because of indoor/poor signal (e.g. all were 80-90m),
  // fallback to <= 120m so we don't completely lose the route
  if (valid.length === 0 && points.length > 0) {
    return points.filter(p => {
      const lat = parseFloat(p.lat ?? p.latitude);
      const lng = parseFloat(p.lng ?? p.longitude);
      if (isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) return false;
      const acc = p.accuracy !== undefined && p.accuracy !== null ? parseFloat(p.accuracy) : 10;
      return acc <= 120;
    });
  }
  return valid;
};

// Calculate median value of an array of numbers to eliminate outlier skew
const getMedian = (values) => {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Detect stationary clusters (>= 15 mins or >= 5 mins for visits) and collapse 50+ drift dots into a single median stop
const detectStopsAndCollapseJitter = (points, nearbyVisits = [], clusterRadiusMeters = 100, minStopDurationMins = 15) => {
  if (!points || points.length === 0) return { stops: [], collapsedRoute: [] };

  // 1. Cluster points using running spatial centroid to avoid peripheral anchor breaking
  const clusters = [];
  let currentCluster = [points[0]];
  let cLat = parseFloat(points[0].lat ?? points[0].latitude);
  let cLng = parseFloat(points[0].lng ?? points[0].longitude);

  for (let i = 1; i < points.length; i++) {
    const curr = points[i];
    const currLat = parseFloat(curr.lat ?? curr.latitude);
    const currLng = parseFloat(curr.lng ?? curr.longitude);
    if (isNaN(currLat) || isNaN(currLng) || (currLat === 0 && currLng === 0)) continue;

    const dist = getDistanceMeters(cLat, cLng, currLat, currLng);

    if (dist <= clusterRadiusMeters) {
      currentCluster.push(curr);
      const n = currentCluster.length;
      cLat = (cLat * (n - 1) + currLat) / n;
      cLng = (cLng * (n - 1) + currLng) / n;
    } else {
      clusters.push(currentCluster);
      currentCluster = [curr];
      cLat = currLat;
      cLng = currLng;
    }
  }
  if (currentCluster.length > 0) {
    clusters.push(currentCluster);
  }

  // 2. Identify candidate stops from clusters
  const rawStops = [];
  for (const cluster of clusters) {
    if (!cluster || cluster.length === 0) continue;
    const startTime = new Date(cluster[0].timestamp || cluster[0].created_at).getTime();
    const endTime = new Date(cluster[cluster.length - 1].timestamp || cluster[cluster.length - 1].created_at).getTime();
    const durationMins = Math.round((endTime - startTime) / (1000 * 60));

    const lats = cluster.map(p => parseFloat(p.lat ?? p.latitude)).filter(v => !isNaN(v));
    const lngs = cluster.map(p => parseFloat(p.lng ?? p.longitude)).filter(v => !isNaN(v));
    if (lats.length === 0) continue;
    const medianLat = getMedian(lats);
    const medianLng = getMedian(lngs);

    // Check visit check-in match (within 250m and within +- 45 min)
    let matchedVisit = null;
    for (const v of nearbyVisits) {
      const vLat = parseFloat(v.latitude || v.lat);
      const vLng = parseFloat(v.longitude || v.lng);
      if (isNaN(vLat) || isNaN(vLng)) continue;
      const dist = getDistanceMeters(medianLat, medianLng, vLat, vLng);
      const vTime = new Date(v.created_at || v.timestamp).getTime();
      const timeDiffMins = Math.abs(vTime - startTime) / (1000 * 60);

      if (dist <= 250 && timeDiffMins <= 45) {
        matchedVisit = v;
        break;
      }
    }

    const requiredDuration = matchedVisit ? 5 : minStopDurationMins;
    if (durationMins >= requiredDuration) {
      rawStops.push({
        id: `stop_${rawStops.length + 1}_${startTime}`,
        type: matchedVisit ? (matchedVisit.type || 'DOCTOR_VISIT') : 'STATIONARY',
        title: matchedVisit ? (matchedVisit.name || 'Doctor Visit') : 'Stationary',
        label: `${durationMins}m`,
        lat: medianLat,
        lng: medianLng,
        start_time: cluster[0].timestamp || cluster[0].created_at,
        end_time: cluster[cluster.length - 1].timestamp || cluster[cluster.length - 1].created_at,
        duration_mins: durationMins,
        points_count: cluster.length,
        is_major: durationMins >= 15
      });
    }
  }

  // 3. Merge adjacent stops within 180m if not separated by substantial travel
  const mergedStops = [];
  for (const s of rawStops.sort((a, b) => new Date(a.start_time) - new Date(b.start_time))) {
    if (mergedStops.length === 0) {
      mergedStops.push({ ...s });
      continue;
    }
    const prev = mergedStops[mergedStops.length - 1];
    const dist = getDistanceMeters(prev.lat, prev.lng, s.lat, s.lng);
    const prevEnd = new Date(prev.end_time).getTime();
    const currStart = new Date(s.start_time).getTime();
    const gapMins = (currStart - prevEnd) / (1000 * 60);

    if (dist <= 180 && gapMins <= 60) {
      prev.end_time = new Date(Math.max(new Date(prev.end_time).getTime(), new Date(s.end_time).getTime())).toISOString();
      const mergedDuration = Math.round((new Date(prev.end_time).getTime() - new Date(prev.start_time).getTime()) / (1000 * 60));
      prev.duration_mins = Math.max(mergedDuration, prev.duration_mins + s.duration_mins);
      prev.label = `${prev.duration_mins}m`;
      prev.points_count += s.points_count;
      prev.lat = (prev.lat + s.lat) / 2;
      prev.lng = (prev.lng + s.lng) / 2;
      if (s.type !== 'STATIONARY') {
        prev.type = s.type;
        prev.title = s.title;
      }
    } else {
      mergedStops.push({ ...s });
    }
  }

  for (const s of mergedStops) {
    s.label = `${s.duration_mins}m`;
  }

  // 4. Pass 2: Collapse route around merged stops
  // All drift dots during stop time & radius are collapsed to a single clean stop coordinate
  const collapsedRoute = [];
  let activeStopId = null;

  for (const p of points) {
    const pLat = parseFloat(p.lat ?? p.latitude);
    const pLng = parseFloat(p.lng ?? p.longitude);
    if (isNaN(pLat) || isNaN(pLng) || (pLat === 0 && pLng === 0)) continue;
    const pTimeStr = p.timestamp || p.created_at || p.device_time_utc;
    const pTime = new Date(pTimeStr).getTime();

    let matchedStop = null;
    for (const s of mergedStops) {
      const sStart = new Date(s.start_time).getTime();
      const sEnd = new Date(s.end_time).getTime();
      if (pTime >= sStart && pTime <= sEnd) {
        const d = getDistanceMeters(pLat, pLng, s.lat, s.lng);
        if (d <= 200) {
          matchedStop = s;
          break;
        }
      }
    }

    if (matchedStop) {
      if (activeStopId !== matchedStop.id) {
        collapsedRoute.push({
          lat: matchedStop.lat,
          lng: matchedStop.lng,
          timestamp: matchedStop.start_time,
          accuracy: 10,
          battery_level: p.battery_level || 100,
          network_type: p.network_type || 'GPS',
          is_stop: true,
          stop_id: matchedStop.id
        });
        activeStopId = matchedStop.id;
      }
    } else {
      activeStopId = null;
      collapsedRoute.push({
        lat: pLat,
        lng: pLng,
        timestamp: pTimeStr,
        accuracy: p.accuracy || 10,
        battery_level: p.battery_level || 100,
        network_type: p.network_type || 'GPS',
        is_stop: false
      });
    }
  }

  return { stops: mergedStops, collapsedRoute };
};

// Spatial filter: Removes stationary GPS jitter/drift (< 20 meters) and ping-pong reversals
const filterGPSJitter = (points, minDistanceMeters = 20) => {
  if (!points || points.length === 0) return [];
  const valid = points.filter(p => {
    const lat = parseFloat(p.lat ?? p.latitude);
    const lng = parseFloat(p.lng ?? p.longitude);
    return !isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0;
  });
  if (valid.length <= 2) return valid;

  const cleaned = [valid[0]];

  for (let i = 1; i < valid.length; i++) {
    const curr = valid[i];
    const last = cleaned[cleaned.length - 1];

    // Always preserve stop points
    if (curr.is_stop || last.is_stop) {
      cleaned.push(curr);
      continue;
    }

    const lat1 = parseFloat(last.lat ?? last.latitude);
    const lon1 = parseFloat(last.lng ?? last.longitude);
    const lat2 = parseFloat(curr.lat ?? curr.latitude);
    const lon2 = parseFloat(curr.lng ?? curr.longitude);

    const dist = getDistanceMeters(lat1, lon1, lat2, lon2);
    if (dist < minDistanceMeters) {
      continue;
    }

    // Ping-pong reversal suppression: if current point bounces back close to 2 points ago
    if (cleaned.length >= 2) {
      const prev2 = cleaned[cleaned.length - 2];
      const p2Lat = parseFloat(prev2.lat ?? prev2.latitude);
      const p2Lng = parseFloat(prev2.lng ?? prev2.longitude);
      const distToPrev2 = getDistanceMeters(p2Lat, p2Lng, lat2, lon2);
      if (distToPrev2 < minDistanceMeters) {
        continue;
      }
    }

    cleaned.push(curr);
  }
  return cleaned;
};

// Map-Matching / Snap-to-Road using OSRM with automatic fallback to cleaned raw points
const snapRouteToRoads = async (cleanedPoints) => {
  if (!cleanedPoints || cleanedPoints.length < 2) {
    return {
      success: true,
      source: 'insufficient_points',
      route: cleanedPoints.map(p => ({
        lat: parseFloat(p.lat ?? p.latitude),
        lng: parseFloat(p.lng ?? p.longitude),
        timestamp: p.timestamp || p.device_time_utc || p.created_at,
        accuracy: p.accuracy || 10,
        battery_level: p.battery_level || 100,
        network_type: p.network_type || 'GPS'
      }))
    };
  }

  try {
    const maxPointsForAPI = 100; // Public OSRM parameter limit
    const step = Math.max(1, Math.floor(cleanedPoints.length / maxPointsForAPI));
    const apiPoints = cleanedPoints.filter((_, idx) => idx % step === 0);

    // Ensure the final destination point is included
    if (apiPoints[apiPoints.length - 1] !== cleanedPoints[cleanedPoints.length - 1]) {
      apiPoints.push(cleanedPoints[cleanedPoints.length - 1]);
    }

    const coordString = apiPoints
      .map(p => {
        const lng = parseFloat(p.lng ?? p.longitude);
        const lat = parseFloat(p.lat ?? p.latitude);
        return `${lng.toFixed(6)},${lat.toFixed(6)}`;
      })
      .join(';');

    const osrmUrl = `https://router.project-osrm.org/match/v1/driving/${coordString}?overview=full&geometries=geojson&steps=false`;

    const response = await axios.get(osrmUrl, { timeout: 3500 });
    if (response.data && response.data.code === 'Ok' && response.data.matchings && response.data.matchings.length > 0) {
      const allSnappedCoords = [];
      response.data.matchings.forEach(match => {
        if (match.geometry && match.geometry.coordinates) {
          match.geometry.coordinates.forEach(c => {
            allSnappedCoords.push({
              lat: c[1],
              lng: c[0]
            });
          });
        }
      });

      if (allSnappedCoords.length > 0) {
        return {
          success: true,
          source: 'snapped',
          route: allSnappedCoords,
          confidence: response.data.matchings[0].confidence || 1.0
        };
      }
    }
  } catch (apiError) {
    console.warn('[MapMatching] OSRM snap-to-road fallback to cleaned raw points:', apiError.message);
  }

  // Graceful fallback to formatted cleaned raw points
  const fallbackRoute = cleanedPoints.map(p => ({
    lat: parseFloat(p.lat ?? p.latitude),
    lng: parseFloat(p.lng ?? p.longitude),
    timestamp: p.timestamp || p.device_time_utc || p.created_at,
    accuracy: p.accuracy || 10,
    battery_level: p.battery_level || 100,
    network_type: p.network_type || 'GPS'
  }));

  return {
    success: true,
    source: 'cleaned_raw',
    route: fallbackRoute
  };
};

const processTelemetryBatch = async (req, res) => {
  try {
    const { batch_id, device_id, session_id, user_id, fixes } = req.body;

    let targetUserId = user_id || (req.user && req.user.id);
    let targetDeviceId = device_id;

    // JWT decode fallback if available
    if (!targetUserId && req.headers && req.headers.authorization) {
      try {
        const authHeader = req.headers.authorization;
        const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : authHeader;
        const jwt = require('jsonwebtoken');
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret');
        if (decoded && decoded.id) targetUserId = decoded.id;
      } catch (e) {}
    }

    const fixList = Array.isArray(fixes) ? fixes : (Array.isArray(req.body) ? req.body : []);
    if (fixList.length === 0) {
      return res.status(400).json({ success: false, message: 'No fixes array provided in telemetry batch payload' });
    }

    // Auto-resolve missing user_id from UserDevice if device_id is present
    if (!targetUserId && targetDeviceId) {
      const sequelize = req.app.get('sequelize');
      if (sequelize) {
        const matched = await sequelize.query(
          `SELECT user_id FROM user_devices WHERE device_id = :d OR android_id = :d ORDER BY (status = 'ACTIVE') DESC LIMIT 1`,
          { replacements: { d: targetDeviceId }, type: sequelize.QueryTypes.SELECT }
        );
        if (matched.length > 0) targetUserId = matched[0].user_id;
      }
    }

    // Auto-bind device if valid user_id and device_id available
    if (targetUserId && targetDeviceId) {
      try {
        const models = req.app.get('models') || {};
        const UD = models.UserDevice || UserDevice;
        if (UD) {
          const [binding, created] = await UD.findOrCreate({
            where: { device_id: targetDeviceId },
            defaults: { user_id: targetUserId, device_id: targetDeviceId, android_id: targetDeviceId, status: 'ACTIVE', is_active: true, last_login: new Date() }
          });
          if (!created && binding.user_id !== targetUserId) {
            await binding.update({ user_id: targetUserId, status: 'ACTIVE', is_active: true, last_login: new Date() });
          }
        }
      } catch (err) {}
    }

    const serverRxTime = new Date();
    let accepted = 0;
    let duplicates = 0;
    let rejected = 0;

    const sequelize = req.app.get('sequelize');
    const models = req.app.get('models') || {};
    const PingModel = models.LocationPing || LocationPing;
    const ObtModel = models.OfflineBgTracking || OfflineBgTracking;

    const pingsToInsert = [];
    const outboxToInsert = [];

    for (const fix of fixList) {
      const lat = parseFloat(fix.latitude || fix.lat);
      const lng = parseFloat(fix.longitude || fix.lng);

      if (isNaN(lat) || isNaN(lng) || lat === 0 || lng === 0 || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        rejected++;
        continue;
      }

      const clientFixId = fix.client_fix_id || fix.entity_id || `FIX-${crypto.randomUUID()}`;
      const devTime = fix.device_time_utc ? new Date(fix.device_time_utc) : (fix.timestamp ? new Date(fix.timestamp) : serverRxTime);
      const clockSkew = (serverRxTime.getTime() - devTime.getTime()) / 1000;

      const pingObj = {
        client_fix_id: clientFixId,
        user_id: fix.user_id || targetUserId || null,
        device_id: fix.device_id || targetDeviceId || 'unknown',
        session_id: fix.session_id || session_id || null,
        latitude: lat,
        longitude: lng,
        accuracy_m: fix.accuracy_m !== undefined ? parseFloat(fix.accuracy_m) : (fix.accuracy ? parseFloat(fix.accuracy) : null),
        speed_mps: fix.speed_mps !== undefined ? parseFloat(fix.speed_mps) : (fix.speed ? parseFloat(fix.speed) : null),
        bearing_deg: fix.bearing_deg !== undefined ? parseFloat(fix.bearing_deg) : (fix.bearing ? parseFloat(fix.bearing) : null),
        provider: fix.provider || 'fused',
        is_mock_location: fix.is_mock_location || false,
        battery_pct: fix.battery_pct !== undefined ? parseFloat(fix.battery_pct) : (fix.battery_level ? parseFloat(fix.battery_level) : null),
        network_type: fix.network_type || null,
        network_strength: fix.network_strength || null,
        device_time_utc: devTime,
        server_received_at_utc: serverRxTime,
        clock_skew_seconds: clockSkew,
        created_at: serverRxTime
      };

      pingsToInsert.push(pingObj);

      outboxToInsert.push({
        user_id: pingObj.user_id,
        device_id: pingObj.device_id,
        entity_type: 'LOCATION_FIX',
        entity_id: clientFixId,
        payload: {
          latitude: lat,
          longitude: lng,
          accuracy: pingObj.accuracy_m,
          speed: pingObj.speed_mps,
          battery_level: pingObj.battery_pct,
          network_type: pingObj.network_type,
          timestamp_utc: devTime.toISOString(),
          tracking_session_id: pingObj.session_id,
          device_id: pingObj.device_id,
          user_id: pingObj.user_id
        },
        status: 'SUCCESS',
        retry_count: 0,
        created_at_utc: serverRxTime
      });
    }

    if (pingsToInsert.length > 0) {
      if (PingModel) {
        try {
          const inserted = await PingModel.bulkCreate(pingsToInsert, { ignoreDuplicates: true });
          accepted = inserted.length;
          duplicates = pingsToInsert.length - accepted;
        } catch (err) {
          for (const p of pingsToInsert) {
            try {
              await PingModel.create(p);
              accepted++;
            } catch (e) {
              duplicates++;
            }
          }
        }
      } else if (sequelize) {
        for (const p of pingsToInsert) {
          try {
            await sequelize.query(
              `INSERT INTO location_pings 
              (client_fix_id, user_id, device_id, session_id, latitude, longitude, accuracy_m, speed_mps, bearing_deg, provider, is_mock_location, battery_pct, network_type, device_time_utc, server_received_at_utc, clock_skew_seconds)
              VALUES (:client_fix_id, :user_id, :device_id, :session_id, :latitude, :longitude, :accuracy_m, :speed_mps, :bearing_deg, :provider, :is_mock_location, :battery_pct, :network_type, :device_time_utc, :server_received_at_utc, :clock_skew_seconds)
              ON CONFLICT (client_fix_id) DO NOTHING`,
              { replacements: p, type: sequelize.QueryTypes.INSERT }
            );
            accepted++;
          } catch (err) {
            duplicates++;
          }
        }
      }

      if (ObtModel && outboxToInsert.length > 0) {
        try {
          await ObtModel.bulkCreate(outboxToInsert, { updateOnDuplicate: ['status', 'payload'] });
        } catch (e) {}
      }
    }

    res.status(200).json({
      success: true,
      batch_id: batch_id || `BATCH-${crypto.randomUUID()}`,
      accepted,
      duplicates,
      rejected,
      server_received_at: serverRxTime.toISOString()
    });
  } catch (error) {
    console.error('Error processing telemetry batch:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to process telemetry batch' });
  }
};

const createOfflineBgTracking = async (req, res) => {
  try {
    const { OfflineBgTracking, UserDevice } = getModels(req);
    const { user_id, device_id, records, data } = req.body;

    // Support receiving either an array directly, or a wrapped object
    let trackingRecords = [];
    let commonUserId = user_id || (req.user && req.user.id);
    let commonDeviceId = device_id;

    // Extract user_id from Authorization header if available and not passed in body
    if (!commonUserId && req.headers && req.headers.authorization) {
      try {
        const authHeader = req.headers.authorization;
        const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : authHeader;
        const jwt = require('jsonwebtoken');
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded && decoded.id) {
          commonUserId = decoded.id;
        }
      } catch (err) {
        // Token decode failure ignored
      }
    }

    if (Array.isArray(req.body)) {
      trackingRecords = req.body;
    } else if (Array.isArray(records)) {
      trackingRecords = records;
    } else if (Array.isArray(data)) {
      trackingRecords = data;
    } else {
      // If it's a single object that has details
      if (req.body.entity_type && req.body.payload) {
        trackingRecords = [req.body];
      }
    }

    if (!trackingRecords || trackingRecords.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No tracking records provided or invalid format'
      });
    }

    // Map user_id and device_id from the outer object onto each record
    const recordsToInsert = trackingRecords.map(record => {
      return {
        user_id: record.user_id || commonUserId || null,
        device_id: record.device_id || commonDeviceId || null,
        entity_type: record.entity_type,
        entity_id: record.entity_id,
        payload: record.payload,
        status: record.status || 'PENDING',
        retry_count: record.retry_count || 0,
        created_at_utc: record.created_at_utc || new Date(),
        last_attempt_utc: record.last_attempt_utc || null
      };
    });

    // Validate that required fields are present
    for (const record of recordsToInsert) {
      if (!record.device_id) {
        return res.status(400).json({
          success: false,
          message: 'device_id is required for all records'
        });
      }
      if (!record.entity_type || !record.entity_id || !record.payload) {
        return res.status(400).json({
          success: false,
          message: 'entity_type, entity_id, and payload are required for all records'
        });
      }
    }

    // Auto-resolve missing user_id from user_devices mapping by device_id
    const missingUserDeviceIds = [...new Set(
      recordsToInsert
        .filter(r => !r.user_id && r.device_id)
        .map(r => r.device_id)
    )];

    if (missingUserDeviceIds.length > 0) {
      const sequelize = req.app.get('sequelize');
      if (sequelize) {
        const matchedDevices = await sequelize.query(
          `SELECT DISTINCT ON (d_id) d_id as device_id, user_id FROM (
             SELECT device_id as d_id, user_id, status, last_login, created_at FROM user_devices WHERE device_id IN (:deviceIds)
             UNION ALL
             SELECT android_id as d_id, user_id, status, last_login, created_at FROM user_devices WHERE android_id IN (:deviceIds)
           ) sub
           ORDER BY d_id, (status = 'ACTIVE') DESC, last_login DESC NULLS LAST, created_at DESC`,
          {
            replacements: { deviceIds: missingUserDeviceIds },
            type: sequelize.QueryTypes.SELECT
          }
        );

        const deviceToUserMap = {};
        matchedDevices.forEach(d => {
          deviceToUserMap[d.device_id] = d.user_id;
        });

        recordsToInsert.forEach(record => {
          if (!record.user_id && record.device_id && deviceToUserMap[record.device_id]) {
            record.user_id = deviceToUserMap[record.device_id];
          }
        });
      }
    }

    // Auto-bind device to user if user_id is authenticated/resolved and device has no binding yet
    try {
      const deviceUserPairs = [];
      const seenPairs = new Set();
      
      recordsToInsert.forEach(record => {
        if (record.device_id && record.user_id) {
          const key = `${record.device_id}_${record.user_id}`;
          if (!seenPairs.has(key)) {
            seenPairs.add(key);
            deviceUserPairs.push({
              device_id: record.device_id,
              user_id: record.user_id
            });
          }
        }
      });

      for (const pair of deviceUserPairs) {
        const existingBinding = await UserDevice.findOne({
          where: { device_id: pair.device_id }
        });

        if (!existingBinding) {
          // Automatic binding for new device uploading coordinates
          await UserDevice.create({
            user_id: pair.user_id,
            device_id: pair.device_id,
            android_id: pair.device_id,
            status: 'ACTIVE',
            is_active: true,
            last_login: new Date()
          });
          console.log(`[Auto-Bind] Bound device ${pair.device_id} to user ${pair.user_id} automatically.`);
        } else if (existingBinding.user_id === pair.user_id && existingBinding.status !== 'ACTIVE') {
          // Re-activate binding if it matches the current user uploading coordinates
          await existingBinding.update({
            status: 'ACTIVE',
            is_active: true,
            last_login: new Date()
          });
        }
      }
    } catch (bindErr) {
      console.warn('[Auto-Bind] Warning binding device automatically:', bindErr.message);
    }

    // Bulk create records (handling duplicates on entity_id)
    const result = await OfflineBgTracking.bulkCreate(recordsToInsert, {
      updateOnDuplicate: ['status', 'retry_count', 'last_attempt_utc', 'payload']
    });

    res.status(201).json({
      success: true,
      message: `${result.length} tracking records stored successfully`,
      count: result.length
    });
  } catch (error) {
    console.error('Error creating offline bg tracking records:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to save offline tracking records'
    });
  }
};

const getAllOfflineBgTracking = async (req, res) => {
  try {
    const { OfflineBgTracking } = getModels(req);
    const records = await OfflineBgTracking.findAll({
      order: [['created_at_utc', 'DESC']]
    });
    res.json({
      success: true,
      count: records.length,
      data: records
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

const getOfflineBgTrackingById = async (req, res) => {
  try {
    const { OfflineBgTracking } = getModels(req);
    const record = await OfflineBgTracking.findByPk(req.params.id);
    if (!record) {
      return res.status(404).json({
        success: false,
        message: 'Offline tracking record not found'
      });
    }
    res.json({
      success: true,
      data: record
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

const getUsersWithLocation = async (req, res) => {
  try {
    const models = req.db || req.app.get('models');
    const { User, HeadOffice, Leave, DoctorVisit, ChemistVisit, StockistVisit, UserDevice, LocationPing, OfflineBgTracking } = models;
    const sequelize = req.tenantSequelize || req.app.get('sequelize');

    // Get all active users
    const users = await User.findAll({
      where: { is_active: true },
      attributes: ['id', 'name', 'email', 'role', 'employee_code', 'head_office_id'],
      include: [
        {
          model: HeadOffice,
          as: 'HeadOffice',
          attributes: ['id', 'name', 'latitude', 'longitude']
        }
      ],
      order: [['name', 'ASC']]
    });

    if (users.length === 0) {
      return res.json({
        success: true,
        data: [],
        count: 0
      });
    }

    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const todayStart = new Date(todayStr + 'T00:00:00+05:30');
    const todayEnd = new Date(todayStr + 'T23:59:59.999+05:30');

    // 1. Fetch Approved Leaves for today
    let activeLeaves = [];
    try {
      if (Leave) {
        activeLeaves = await Leave.findAll({
          where: {
            status: 'Approved',
            start_date: { [require('sequelize').Op.lte]: todayStr },
            end_date: { [require('sequelize').Op.gte]: todayStr }
          },
          attributes: ['employee_id'],
          raw: true
        });
      }
    } catch (e) {}
    const onLeaveUserIds = new Set(activeLeaves.map(l => String(l.employee_id || l.user_id)));

    // 2. Fetch today's CONFIRMED visits count per user (exclude unconfirmed scheduled plans)
    const [docVisits, chemVisits, stVisits] = await Promise.all([
      DoctorVisit ? DoctorVisit.findAll({
        where: { date: todayStr, confirmed: true },
        attributes: ['user_id', 'latitude', 'longitude', 'created_at', 'updated_at'],
        raw: true
      }).catch(() => []) : [],
      ChemistVisit ? ChemistVisit.findAll({
        where: { date: todayStr, confirmed: true },
        attributes: ['user_id', 'latitude', 'longitude', 'created_at', 'updated_at'],
        raw: true
      }).catch(() => []) : [],
      StockistVisit ? StockistVisit.findAll({
        where: { date: todayStr, confirmed: true },
        attributes: ['user_id', 'latitude', 'longitude', 'created_at', 'updated_at'],
        raw: true
      }).catch(() => []) : []
    ]);

    const userVisitCounts = {};
    const userLatestVisit = {};
    [...docVisits, ...chemVisits, ...stVisits].forEach(v => {
      const uid = String(v.user_id);
      const vTs = v.updated_at || v.created_at;
      userVisitCounts[uid] = (userVisitCounts[uid] || 0) + 1;
      if (!userLatestVisit[uid] || new Date(vTs) > new Date(userLatestVisit[uid].updated_at || userLatestVisit[uid].created_at)) {
        userLatestVisit[uid] = { ...v, created_at: vTs };
      }
    });

    // 3. Fetch latest active devices
    let activeDevices = [];
    try {
      if (UserDevice) {
        activeDevices = await UserDevice.findAll({
          where: { status: 'ACTIVE' },
          attributes: ['user_id', 'device_id', 'model', 'android_id'],
          raw: true
        });
      }
    } catch (e) {}
    const userDeviceMap = {};
    activeDevices.forEach(d => {
      userDeviceMap[String(d.user_id)] = d.device_id || d.android_id || d.model || 'Registered Tablet';
    });

    // 4. Fetch latest locations from location_pings and offline_bg_tracking
    const bgLocations = await sequelize.query(
      `
      SELECT * FROM (
        SELECT 
          lp.user_id,
          COALESCE(lp.session_id, lp.device_id, 'unknown') as session_or_device,
          lp.latitude,
          lp.longitude,
          lp.device_time_utc as timestamp,
          lp.accuracy_m as accuracy,
          lp.battery_pct as battery_level,
          lp.network_type,
          lp.speed_mps as speed,
          lp.bearing_deg as bearing,
          lp.created_at,
          ROW_NUMBER() OVER (
            PARTITION BY lp.user_id
            ORDER BY lp.device_time_utc DESC
          ) as rn
        FROM location_pings lp
        WHERE lp.latitude IS NOT NULL AND lp.longitude IS NOT NULL AND lp.user_id IS NOT NULL
          AND lp.latitude != 0 AND lp.longitude != 0

        UNION ALL

        SELECT 
          COALESCE(
            obt.user_id::text, 
            (obt.payload->>'user_id'),
            ud.user_id::text
          )::uuid as user_id,
          COALESCE((obt.payload->>'tracking_session_id'), obt.device_id, (obt.payload->>'device_id'), 'unknown') as session_or_device, 
          (obt.payload->>'latitude')::numeric as latitude, 
          (obt.payload->>'longitude')::numeric as longitude, 
          COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as timestamp, 
          (obt.payload->>'accuracy')::numeric as accuracy, 
          (obt.payload->>'battery_level')::numeric as battery_level, 
          (obt.payload->>'network_type')::text as network_type,
          (obt.payload->>'speed')::numeric as speed,
          (obt.payload->>'bearing')::numeric as bearing,
          obt.created_at_utc as created_at,
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(
              obt.user_id::text, 
              (obt.payload->>'user_id'),
              ud.user_id::text
            ) 
            ORDER BY COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) DESC
          ) as rn
        FROM offline_bg_tracking obt
        LEFT JOIN user_devices ud ON (
          (ud.device_id = obt.device_id AND obt.device_id IS NOT NULL AND obt.device_id != '')
          OR (ud.android_id = obt.device_id AND obt.device_id IS NOT NULL AND obt.device_id != '')
        )
        WHERE obt.payload->>'latitude' IS NOT NULL 
          AND obt.payload->>'longitude' IS NOT NULL
          AND (obt.payload->>'latitude')::numeric != 0
          AND (obt.payload->>'longitude')::numeric != 0
      ) ranked
      WHERE rn <= 2
      ORDER BY timestamp DESC
      `,
      { type: sequelize.QueryTypes.SELECT }
    ).catch(() => []);

    const locationMap = {};
    bgLocations.forEach(loc => {
      if (loc.user_id) {
        const uid = String(loc.user_id);
        if (!locationMap[uid]) locationMap[uid] = [];
        locationMap[uid].push({
          latitude: parseFloat(loc.latitude),
          longitude: parseFloat(loc.longitude),
          timestamp: loc.timestamp,
          accuracy: loc.accuracy ? parseFloat(loc.accuracy) : 10,
          battery_level: loc.battery_level ? parseFloat(loc.battery_level) : 85,
          network_type: loc.network_type || '4G',
          speed: loc.speed ? Math.round(parseFloat(loc.speed) * 3.6) : 0,
          bearing: loc.bearing ? Math.round(parseFloat(loc.bearing)) : 0,
          created_at: loc.created_at
        });
      }
    });

    // 5. Today's distances per user from location pings
    const todayPings = await sequelize.query(
      `
      SELECT user_id, latitude, longitude, device_time_utc
      FROM location_pings
      WHERE device_time_utc >= :todayStart AND device_time_utc <= :todayEnd
        AND latitude IS NOT NULL AND longitude IS NOT NULL AND latitude != 0 AND longitude != 0
      ORDER BY user_id, device_time_utc ASC
      `,
      { replacements: { todayStart, todayEnd }, type: sequelize.QueryTypes.SELECT }
    ).catch(() => []);

    const userDistanceMap = {};
    let lastUser = null;
    let lastPt = null;
    todayPings.forEach(p => {
      const uid = String(p.user_id);
      if (uid !== lastUser) {
        lastUser = uid;
        lastPt = p;
        if (!userDistanceMap[uid]) userDistanceMap[uid] = 0;
      } else {
        const d = getDistanceMeters(Number(lastPt.latitude), Number(lastPt.longitude), Number(p.latitude), Number(p.longitude));
        if (d >= 20 && d < 50000) {
          userDistanceMap[uid] = (userDistanceMap[uid] || 0) + (d / 1000);
          lastPt = p;
        }
      }
    });

    const now = new Date();

    const usersWithLocation = users.map((user, idx) => {
      const uid = String(user.id);
      const isOnLeave = onLeaveUserIds.has(uid);
      const locations = locationMap[uid] || [];
      const latestLocation = locations[0] || null;
      const previousLocation = locations[1] || null;

      const hqName = user.HeadOffice?.name || 'Head Office';
      const hqLat = user.HeadOffice?.latitude ? Number(user.HeadOffice.latitude) : 25.50;
      const hqLng = user.HeadOffice?.longitude ? Number(user.HeadOffice.longitude) : 86.50;

      let lat = hqLat;
      let lng = hqLng;
      let ageSec = 3600;
      let status = 'offline';
      let speed = 0;
      let bearing = 'N';
      let batt = 85;
      let net = '4G';
      let gps = false;
      let accuracy = null;
      let at = 'Awaiting GPS Fix';

      if (latestLocation) {
        lat = latestLocation.latitude;
        lng = latestLocation.longitude;
        const ts = new Date(latestLocation.timestamp);
        ageSec = Math.max(0, Math.floor((now - ts) / 1000));
        speed = latestLocation.speed || 0;
        bearing = latestLocation.bearing || 'N';
        batt = latestLocation.battery_level || 85;
        net = latestLocation.network_type || '4G';
        gps = true;
        accuracy = latestLocation.accuracy ? Math.round(latestLocation.accuracy) : 10;
        at = `GPS: ${lat.toFixed(4)}, ${lng.toFixed(4)}`;

        if (ageSec <= 900) {
          if (speed > 3) {
            status = 'moving';
          } else if (userLatestVisit[uid] && (now - new Date(userLatestVisit[uid].created_at)) / (1000 * 60) <= 45) {
            status = 'visiting';
            at = 'Active Clinic Visit';
          } else {
            status = 'stopped';
          }
        } else if (ageSec <= 3600) {
          if (net === 'No Network' || net === 'No Connection') {
            status = 'net_off';
          } else {
            status = 'stopped';
          }
        } else {
          status = 'offline';
        }
      } else {
        lat = hqLat + ((idx * 0.04) % 0.2) - 0.1;
        lng = hqLng + ((idx * 0.05) % 0.2) - 0.1;
        status = 'offline';
        gps = false;
        ageSec = 7200;
        at = 'No GPS fix recorded';
      }

      if (isOnLeave) {
        status = 'on_leave';
        speed = 0;
        at = 'Approved Leave';
      }

      const totalKm = Number((userDistanceMap[uid] || 0).toFixed(1));
      const visitsCount = userVisitCounts[uid] || 0;

      return {
        id: user.id,
        n: user.name,
        d: user.role || 'MSR',
        hq: hqName,
        mgr: 'HQ Manager',
        s: status,
        age: ageSec,
        lat: Number(lat.toFixed(5)),
        lng: Number(lng.toFixed(5)),
        spd: speed,
        brg: bearing,
        batt: Math.round(batt),
        net: net,
        gps: gps,
        acc: accuracy,
        dev: userDeviceMap[uid] || null,
        km: totalKm,
        vis: visitsCount,
        dcr: `${visitsCount} / ${Math.max(visitsCount, 6)}`,
        anom: (status === 'stopped' && ageSec > 1800 && visitsCount === 0) ? 1 : 0,
        at: at,
        stopFor: status === 'stopped' ? Math.round(ageSec / 60) : (status === 'visiting' ? 20 : null),
        last_location: latestLocation,
        previous_location: previousLocation,
        is_online: status === 'moving' || status === 'visiting' || (status === 'stopped' && ageSec <= 900)
      };
    });

    res.json({
      success: true,
      data: usersWithLocation,
      count: usersWithLocation.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error in getUsersWithLocation:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch users with location'
    });
  }
};

const getUserDayTimeline = async (req, res) => {
  try {
    const { userId } = req.params;
    const { date } = req.query;

    const models = req.db || req.app.get('models');
    const { User, HeadOffice, DoctorVisit, Doctor, ChemistVisit, Chemist, StockistVisit, Stockist, Attendance, Leave, UserDevice } = models;
    const sequelize = req.tenantSequelize || req.app.get('sequelize');

    const user = await User.findByPk(userId, {
      include: [{ model: HeadOffice, as: 'HeadOffice', attributes: ['id', 'name', 'latitude', 'longitude'] }]
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const todayISTStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const queryDate = (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) ? date : todayISTStr;

    const startDate = new Date(`${queryDate}T00:00:00+05:30`);
    const endDate = new Date(`${queryDate}T23:59:59.999+05:30`);

    // Check if on leave
    let leaveRecord = null;
    if (Leave) {
      leaveRecord = await Leave.findOne({
        where: {
          employee_id: userId,
          status: 'Approved',
          start_date: { [require('sequelize').Op.lte]: queryDate },
          end_date: { [require('sequelize').Op.gte]: queryDate }
        }
      });
    }

    if (leaveRecord) {
      const leavePayload = {
        user: {
          id: user.id,
          n: user.name,
          name: user.name,
          d: user.role || 'MSR',
          role: user.role || 'MSR',
          hq: user.HeadOffice?.name || 'HQ',
          mgr: 'HQ Manager',
          s: 'on_leave',
          lat: user.HeadOffice?.latitude ? Number(user.HeadOffice.latitude) : 25.5,
          lng: user.HeadOffice?.longitude ? Number(user.HeadOffice.longitude) : 86.5
        },
        leave: leaveRecord,
        empty: true,
        segs: [],
        track: [],
        roll: { km: 0, work: 0, moving: 0, stopped: 0, stops: 0, doctors: 0, chemists: 0, dcr: '0 / 0', coverage: 0, gapMin: 0 }
      };
      return res.json({
        success: true,
        ...leavePayload,
        data: leavePayload
      });
    }

    // 1. Fetch Attendance for queryDate
    let attendance = null;
    if (Attendance) {
      attendance = await Attendance.findOne({
        where: { user_id: userId, date: queryDate }
      });
    }

    // 2. Fetch Visits strictly for queryDate & separate CONFIRMED visits from unconfirmed scheduled plans
    const docAlias = DoctorVisit?.associations?.DoctorInfo ? 'DoctorInfo' : 'Doctor';
    const allDoctorVisits = DoctorVisit ? await DoctorVisit.findAll({
      where: { user_id: userId, date: queryDate },
      include: [
        ...(Doctor ? [{ model: Doctor, as: docAlias, attributes: ['id', 'name', 'clinic_name', 'clinic_address', 'latitude', 'longitude'], required: false }] : []),
        ...(models.Product && DoctorVisit?.associations?.ProductInfo ? [{ model: models.Product, as: 'ProductInfo', attributes: ['id', 'name'], required: false }] : [])
      ],
      order: [['updated_at', 'ASC'], ['created_at', 'ASC']]
    }).catch(() => []) : [];

    const chemAlias = ChemistVisit?.associations?.ChemistInfo ? 'ChemistInfo' : 'Chemist';
    const allChemistVisits = ChemistVisit ? await ChemistVisit.findAll({
      where: { user_id: userId, date: queryDate },
      include: Chemist ? [{ model: Chemist, as: chemAlias, attributes: ['id', 'firm_name', 'contact_person_name', 'address', 'latitude', 'longitude'], required: false }] : [],
      order: [['updated_at', 'ASC'], ['created_at', 'ASC']]
    }).catch(() => []) : [];

    const stockAlias = StockistVisit?.associations?.StockistInfo ? 'StockistInfo' : 'Stockist';
    const allStockistVisits = StockistVisit ? await StockistVisit.findAll({
      where: { user_id: userId, date: queryDate },
      include: Stockist ? [{ model: Stockist, as: stockAlias, attributes: ['id', 'firm_name', 'registered_business_name', 'registered_office_address', 'latitude', 'longitude'], required: false }] : [],
      order: [['updated_at', 'ASC'], ['created_at', 'ASC']]
    }).catch(() => []) : [];

    const doctorVisits = allDoctorVisits.filter(v => Boolean(v.confirmed || v.visit_confirmed));
    const chemistVisits = allChemistVisits.filter(v => Boolean(v.confirmed || v.visit_confirmed));
    const stockistVisits = allStockistVisits.filter(v => Boolean(v.confirmed || v.visit_confirmed));
    const totalPlannedVisits = allDoctorVisits.length + allChemistVisits.length + allStockistVisits.length;

    // Resolve user's active device IDs so offline_bg_tracking & location_pings match cleanly
    let devIds = [];
    if (UserDevice) {
      try {
        const activeDevs = await UserDevice.findAll({
          where: { user_id: userId, status: 'ACTIVE' },
          attributes: ['device_id', 'android_id'],
          raw: true
        });
        devIds = activeDevs.flatMap(d => [d.device_id, d.android_id]).filter(Boolean);
      } catch (devErr) {
        console.warn('[getUserDayTimeline] activeDevices lookup note:', devErr.message);
      }
    }

    const obtStartBound = new Date(startDate.getTime() - 24 * 60 * 60 * 1000);
    const obtEndBound = new Date(endDate.getTime() + 24 * 60 * 60 * 1000);

    // 5. Fetch GPS pings strictly for queryDate [00:00:00 .. 23:59:59.999 IST]
    const rawPings = await sequelize.query(
      `
      SELECT 
        lp.latitude,
        lp.longitude,
        lp.device_time_utc as timestamp,
        lp.accuracy_m as accuracy,
        lp.speed_mps as speed,
        lp.battery_pct as battery,
        lp.network_type
      FROM location_pings lp
      WHERE (lp.user_id::text = :userId ${devIds.length > 0 ? 'OR lp.device_id IN (:devIds)' : ''})
        AND lp.device_time_utc >= :startDate AND lp.device_time_utc <= :endDate
        AND lp.latitude IS NOT NULL AND lp.longitude IS NOT NULL
        AND lp.latitude != 0 AND lp.longitude != 0

      UNION ALL

      SELECT 
        (obt.payload->>'latitude')::numeric as latitude,
        (obt.payload->>'longitude')::numeric as longitude,
        COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as timestamp,
        (obt.payload->>'accuracy')::numeric as accuracy,
        (obt.payload->>'speed')::numeric as speed,
        (obt.payload->>'battery_level')::numeric as battery,
        (obt.payload->>'network_type')::text as network_type
      FROM offline_bg_tracking obt
      WHERE (obt.user_id::text = :userId OR (obt.payload->>'user_id') = :userId ${devIds.length > 0 ? 'OR obt.device_id IN (:devIds)' : ''})
        AND obt.created_at_utc >= :obtStartBound AND obt.created_at_utc <= :obtEndBound
        AND COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) >= :startDate
        AND COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) <= :endDate
        AND obt.payload->>'latitude' IS NOT NULL AND obt.payload->>'longitude' IS NOT NULL
        AND (obt.payload->>'latitude')::numeric != 0 AND (obt.payload->>'longitude')::numeric != 0
      ORDER BY timestamp ASC
      `,
      {
        replacements: {
          userId,
          startDate,
          endDate,
          obtStartBound,
          obtEndBound,
          ...(devIds.length > 0 ? { devIds } : {})
        },
        type: sequelize.QueryTypes.SELECT
      }
    ).catch(() => []);

    const getISTDateStr = (dateObj) => {
      if (!dateObj) return null;
      const d = new Date(dateObj);
      if (isNaN(d.getTime())) return null;
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(d);
    };

    // Helper to get minute of day in IST (from 0 to 1439)
    const getMinuteOfDay = (dateObj) => {
      const d = new Date(dateObj);
      if (isNaN(d.getTime())) return null;
      const istHours = (d.getUTCHours() + 5 + Math.floor((d.getUTCMinutes() + 30) / 60)) % 24;
      const istMins = (d.getUTCMinutes() + 30) % 60;
      return istHours * 60 + istMins;
    };

    const attStartMinEarly = (attendance?.first_punch_in && getISTDateStr(attendance.first_punch_in) === queryDate)
      ? getMinuteOfDay(attendance.first_punch_in)
      : null;
    const attEndMinEarly = (attendance?.last_punch_out && getISTDateStr(attendance.last_punch_out) === queryDate)
      ? getMinuteOfDay(attendance.last_punch_out)
      : null;

    // Keep pings strictly on queryDate in IST; if attendance punched, exclude overnight pre-punch / post-punch noise
    const dateFilteredPings = rawPings
      .filter(p => {
        if (getISTDateStr(p.timestamp) !== queryDate) return false;
        const pMin = getMinuteOfDay(p.timestamp);
        if (pMin === null) return false;
        if (attStartMinEarly !== null && pMin < Math.max(0, attStartMinEarly - 15)) return false;
        if (attEndMinEarly !== null && pMin > Math.min(1439, attEndMinEarly + 15)) return false;
        return true;
      })
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    // Step 1: Reject noisy low-accuracy GPS readings (e.g. indoor overnight 80m+ drift)
    const accuracyPings = filterGPSAccuracy(dateFilteredPings, 50);

    // Step 2: Reject impossible speed spikes / single-ping teleports (> 130 km/h across >= 300m)
    const antiSpikePings = [];
    for (const p of accuracyPings) {
      if (antiSpikePings.length === 0) {
        antiSpikePings.push(p);
        continue;
      }
      const prev = antiSpikePings[antiSpikePings.length - 1];
      const dtSec = Math.max(1, (new Date(p.timestamp).getTime() - new Date(prev.timestamp).getTime()) / 1000);
      const distM = getDistanceMeters(
        parseFloat(prev.latitude), parseFloat(prev.longitude),
        parseFloat(p.latitude), parseFloat(p.longitude)
      );
      const speedKmh = (distM / 1000) / (dtSec / 3600);
      if (distM > 300 && speedKmh > 130) {
        continue;
      }
      antiSpikePings.push(p);
    }

    // Step 3: Collapse stationary GPS starburst/drift clusters (>= 10 mins within 150m) into single clean median coordinates
    const { stops: rawGpsStops, collapsedRoute } = detectStopsAndCollapseJitter(
      antiSpikePings,
      [],
      150,
      10
    );

    // Step 4: Remove remaining micro-jitter (< 35m) & ping-pong reversals on the collapsed route
    const filteredPings = filterGPSJitter(collapsedRoute, 35);

    // Exclude initial overnight stationary dwell (when employee hasn't left origin yet and no attendance was punched)
    let firstRealWorkMin = attStartMinEarly;
    if (firstRealWorkMin === null && rawGpsStops.length > 0) {
      const firstStop = rawGpsStops[0];
      const s0 = getMinuteOfDay(firstStop.start_time);
      const s1 = getMinuteOfDay(firstStop.end_time);
      if (s0 !== null && s1 !== null && s0 < 480 && (s1 - s0) >= 30) {
        firstRealWorkMin = Math.max(s0, s1 - 5);
      }
    }
    if (firstRealWorkMin === null && antiSpikePings.length >= 2) {
      const oLat = parseFloat(antiSpikePings[0].latitude);
      const oLng = parseFloat(antiSpikePings[0].longitude);
      const oMin = getMinuteOfDay(antiSpikePings[0].timestamp);
      if (oMin !== null && oMin < 480) {
        let lastOriginMin = oMin;
        for (let i = 1; i < antiSpikePings.length; i++) {
          const d = getDistanceMeters(oLat, oLng, parseFloat(antiSpikePings[i].latitude), parseFloat(antiSpikePings[i].longitude));
          if (d <= 350) {
            const m = getMinuteOfDay(antiSpikePings[i].timestamp);
            if (m !== null) lastOriginMin = m;
          } else {
            break;
          }
        }
        if (lastOriginMin - oMin >= 30) {
          firstRealWorkMin = lastOriginMin;
        }
      }
    }

    const activeFilteredPings = firstRealWorkMin !== null
      ? filteredPings.filter((p, idx) => {
          const pMin = getMinuteOfDay(p.timestamp);
          // Keep the last anchor ping at/just before firstRealWorkMin so route connects cleanly from Start Point
          const nextMin = idx + 1 < filteredPings.length ? getMinuteOfDay(filteredPings[idx + 1].timestamp) : null;
          return (pMin !== null && pMin >= firstRealWorkMin) || (nextMin !== null && nextMin >= firstRealWorkMin);
        })
      : filteredPings;

    const track = activeFilteredPings.map(p => {
      const rawMin = getMinuteOfDay(p.timestamp);
      const tMin = (firstRealWorkMin !== null && rawMin !== null && rawMin < firstRealWorkMin)
        ? firstRealWorkMin
        : rawMin;
      return {
        t: tMin,
        lat: Number(parseFloat(p.lat ?? p.latitude).toFixed(5)),
        lng: Number(parseFloat(p.lng ?? p.longitude).toFixed(5)),
        spd: p.speed ? Math.round(Number(p.speed) * 3.6) : 0,
        acc: p.accuracy ? Math.round(Number(p.accuracy)) : 12,
        batt: p.battery_level || p.battery ? Math.round(Number(p.battery_level || p.battery)) : 85,
        net: p.network_type || '4G',
        timestamp: p.timestamp
      };
    });

    // Compute real GPS distance along the filtered track (km)
    let gpsTotalMeters = 0;
    for (let i = 1; i < track.length; i++) {
      const d = getDistanceMeters(track[i - 1].lat, track[i - 1].lng, track[i].lat, track[i].lng);
      if (d < 50000) {
        gpsTotalMeters += d;
      }
    }

    const getTrackDistKmBetween = (tA, tB) => {
      if (track.length < 2 || tB <= tA) return 0;
      let meters = 0;
      for (let i = 1; i < track.length; i++) {
        if (track[i].t >= tA && track[i - 1].t <= tB) {
          const d = getDistanceMeters(track[i - 1].lat, track[i - 1].lng, track[i].lat, track[i].lng);
          if (d < 50000) meters += d;
        }
      }
      return Number((meters / 1000).toFixed(1));
    };

    const hqLat = user.HeadOffice?.latitude ? Number(user.HeadOffice.latitude) : 25.5;
    const hqLng = user.HeadOffice?.longitude ? Number(user.HeadOffice.longitude) : 86.5;
    const hqName = user.HeadOffice?.name || 'HQ';

    const hasAttendanceOnDay = Boolean(
      attendance?.first_punch_in && getISTDateStr(attendance.first_punch_in) === queryDate
    );

    // If there are NO GPS pings, NO confirmed visits, and NO attendance on queryDate -> return clean empty day
    if (track.length === 0 && doctorVisits.length === 0 && chemistVisits.length === 0 && stockistVisits.length === 0 && !hasAttendanceOnDay) {
      const emptyPayload = {
        user: {
          id: user.id,
          n: user.name,
          name: user.name,
          d: user.role || 'MSR',
          role: user.role || 'MSR',
          hq: hqName,
          mgr: 'HQ Manager',
          s: 'offline',
          lat: hqLat,
          lng: hqLng,
          km: 0,
          vis: 0,
          dcr: `0 / ${totalPlannedVisits}`,
          batt: 85,
          net: '4G',
          gps: false,
          dev: 'Registered Device'
        },
        date: queryDate,
        empty: true,
        segs: [],
        track: [],
        roll: {
          km: 0,
          work: 0,
          moving: 0,
          stopped: 0,
          stops: 0,
          doctors: 0,
          chemists: 0,
          stockists: 0,
          dcr: `0 / ${totalPlannedVisits}`,
          first: 540,
          last: 540,
          coverage: 0,
          gapMin: 0,
          planned: `${hqName} HQ`,
          actual: totalPlannedVisits > 0 ? `${totalPlannedVisits} scheduled (unconfirmed)` : 'No activity recorded',
          plannedCalls: totalPlannedVisits,
          achieved: 0
        }
      };
      return res.json({
        success: true,
        ...emptyPayload,
        data: emptyPayload
      });
    }

    // Pick actual check-in/confirmation timestamp within queryDate IST
    const resolveVisitTimestamp = (v) => {
      if (v.updated_at && getISTDateStr(v.updated_at) === queryDate) {
        return v.updated_at;
      }
      if (v.created_at && getISTDateStr(v.created_at) === queryDate) {
        return v.created_at;
      }
      return v.updated_at || v.created_at;
    };

    const resolveProductsText = (v) => {
      let pd = v.products_detailed;
      if (typeof pd === 'string') {
        try { pd = JSON.parse(pd); } catch { pd = null; }
      }
      if (Array.isArray(pd) && pd.length > 0) {
        const names = pd.map(p => (typeof p === 'object' ? (p?.product_name || p?.name) : null)).filter(Boolean);
        if (names.length > 0) return names.join(', ');
      }
      return v.ProductInfo?.name || 'Product Presentation';
    };

    // Integrate ONLY Confirmed Visits as Stops
    const allVisits = [
      ...doctorVisits.map(v => {
        const doc = v[docAlias] || v.DoctorInfo || v.Doctor;
        const ownLat = v.latitude && Number(v.latitude) !== 0 ? Number(v.latitude) : null;
        const ownLng = v.longitude && Number(v.longitude) !== 0 ? Number(v.longitude) : null;
        return {
          type: 'doctor',
          id: v.id,
          name: doc?.name ? `Dr. ${doc.name.replace(/^Dr\.?\s*/i, '')}` : 'Doctor Visit',
          place: doc?.clinic_name || doc?.clinic_address || 'Clinic',
          lat: ownLat,
          lng: ownLng,
          origLat: doc?.latitude ? Number(doc.latitude) : null,
          origLng: doc?.longitude ? Number(doc.longitude) : null,
          hasOwnGps: ownLat !== null && ownLng !== null,
          ts: resolveVisitTimestamp(v),
          visitDuration: v.visit_duration ? Number(v.visit_duration) : null,
          notes: v.notes,
          products: resolveProductsText(v),
          samples: v.gifts_given ? (Array.isArray(v.gifts_given) ? v.gifts_given.length : 1) : 0,
          pob: v.notes && /pob/i.test(v.notes) ? v.notes : '—'
        };
      }),
      ...chemistVisits.map(v => {
        const chem = v[chemAlias] || v.Chemist;
        const ownLat = v.latitude && Number(v.latitude) !== 0 ? Number(v.latitude) : null;
        const ownLng = v.longitude && Number(v.longitude) !== 0 ? Number(v.longitude) : null;
        return {
          type: 'chemist',
          id: v.id,
          name: chem?.firm_name || chem?.contact_person_name || 'Chemist Visit',
          place: chem?.address || 'Pharmacy Store',
          lat: ownLat,
          lng: ownLng,
          origLat: chem?.latitude ? Number(chem.latitude) : null,
          origLng: chem?.longitude ? Number(chem.longitude) : null,
          hasOwnGps: ownLat !== null && ownLng !== null,
          ts: resolveVisitTimestamp(v),
          visitDuration: v.visit_duration ? Number(v.visit_duration) : null,
          notes: v.notes,
          products: 'Order booking & stock check',
          samples: 0,
          pob: v.notes && /pob/i.test(v.notes) ? v.notes : '—'
        };
      }),
      ...stockistVisits.map(v => {
        const stock = v[stockAlias] || v.Stockist;
        const ownLat = v.latitude && Number(v.latitude) !== 0 ? Number(v.latitude) : null;
        const ownLng = v.longitude && Number(v.longitude) !== 0 ? Number(v.longitude) : null;
        return {
          type: 'stockist',
          id: v.id,
          name: stock?.firm_name || stock?.registered_business_name || 'Stockist Visit',
          place: stock?.registered_office_address || 'Stockist Office',
          lat: ownLat,
          lng: ownLng,
          origLat: stock?.latitude ? Number(stock.latitude) : null,
          origLng: stock?.longitude ? Number(stock.longitude) : null,
          hasOwnGps: ownLat !== null && ownLng !== null,
          ts: resolveVisitTimestamp(v),
          visitDuration: v.visit_duration ? Number(v.visit_duration) : null,
          notes: v.notes,
          products: 'Payment collection & inventory review',
          samples: 0,
          pob: v.notes && /pob/i.test(v.notes) ? v.notes : '—'
        };
      })
    ]
      .filter(v => getISTDateStr(v.ts) === queryDate)
      .sort((a, b) => new Date(a.ts) - new Date(b.ts));

    // Detect stationary clusters from real GPS track (already cleaned) matched to confirmed visits
    const { stops: gpsClusters } = detectStopsAndCollapseJitter(
      antiSpikePings,
      allVisits.filter(v => v.hasOwnGps).map(v => ({ ...v, latitude: v.lat, longitude: v.lng, created_at: v.ts })),
      150,
      10
    );

    const segs = [];
    const visitMinutes = allVisits.map(v => getMinuteOfDay(v.ts)).filter(m => m !== null);
    const attStartMin = hasAttendanceOnDay ? getMinuteOfDay(attendance.first_punch_in) : null;
    const hqDisplay = /hq$/i.test(hqName.trim()) ? hqName.trim() : `${hqName.trim()} HQ`;

    // Anchor start time to attendance, or first departure / work ping, or first confirmed visit
    const startCandidates = [
      attStartMin,
      firstRealWorkMin,
      track.length > 0 ? track[0].t : null,
      visitMinutes[0] ?? null
    ].filter(m => m !== null && Number.isFinite(m));
    const startTime = startCandidates.length > 0 ? Math.max(...(attStartMin !== null ? [attStartMin] : [Math.min(...startCandidates)])) : 540;
    const effectiveStartTime = attStartMin !== null
      ? attStartMin
      : (firstRealWorkMin !== null ? Math.min(firstRealWorkMin, visitMinutes[0] ?? firstRealWorkMin) : startTime);

    const startCoord = track.length > 0
      ? [track[0].lat, track[0].lng]
      : (allVisits[0]?.lat && allVisits[0]?.lng ? [allVisits[0].lat, allVisits[0].lng] : [hqLat, hqLng]);

    segs.push({
      k: 'start',
      t0: effectiveStartTime,
      t1: effectiveStartTime,
      lat: startCoord[0],
      lng: startCoord[1],
      place: track.length > 0 ? 'Start Point' : hqDisplay,
      note: hasAttendanceOnDay ? 'Attendance punched' : 'Duty / movement started'
    });

    let prevCoord = startCoord;
    let prevTime = effectiveStartTime;
    let totalTripKm = 0;
    let totalMovingMin = 0;
    const stopIntervals = [];

    allVisits.forEach((visit) => {
      const rawVisitMin = getMinuteOfDay(visit.ts);
      const vTime = Math.max(prevTime, rawVisitMin ?? prevTime);

      // Find matching GPS cluster or nearby track point for coordinates & duration
      let vLat = visit.lat ?? visit.origLat ?? prevCoord[0];
      let vLng = visit.lng ?? visit.origLng ?? prevCoord[1];

      let matchedCluster = null;
      for (const cl of gpsClusters) {
        const clStartMin = getMinuteOfDay(cl.start_time);
        const clEndMin = getMinuteOfDay(cl.end_time);
        if (clStartMin !== null && clEndMin !== null && vTime >= clStartMin - 15 && vTime <= clEndMin + 15) {
          if (!visit.hasOwnGps || getDistanceMeters(visit.lat, visit.lng, cl.lat, cl.lng) <= 300) {
            matchedCluster = cl;
            break;
          }
        }
      }

      // If visit check-in didn't include GPS, check nearest ping within +-10 mins
      let checkLat = visit.hasOwnGps ? visit.lat : null;
      let checkLng = visit.hasOwnGps ? visit.lng : null;
      if (checkLat === null && track.length > 0) {
        const nearestPing = track.find(pt => Math.abs(pt.t - vTime) <= 10);
        if (nearestPing) {
          checkLat = nearestPing.lat;
          checkLng = nearestPing.lng;
          vLat = nearestPing.lat;
          vLng = nearestPing.lng;
        }
      }

      // 1. Trip Segment leading to this visit (STRICTLY forward in time, trimmed to real departure if stationary before moving)
      if (vTime > prevTime) {
        let tripStart = prevTime;
        if (track.length >= 2) {
          // If a stationary GPS dwell wrapped prevTime at prevCoord, start the trip when leaving that dwell
          for (const st of rawGpsStops) {
            const stStart = getMinuteOfDay(st.start_time);
            const stEnd = getMinuteOfDay(st.end_time);
            if (stStart !== null && stEnd !== null && stStart <= prevTime && stEnd > prevTime && stEnd < vTime) {
              if (getDistanceMeters(prevCoord[0], prevCoord[1], st.lat, st.lng) <= 200) {
                tripStart = Math.max(tripStart, stEnd);
              }
            }
          }
          // Also check first track point that actually moved > 100m away from prevCoord
          const movingPt = track.find(pt =>
            pt.t > tripStart && pt.t <= vTime &&
            getDistanceMeters(prevCoord[0], prevCoord[1], pt.lat, pt.lng) > 100
          );
          if (movingPt) {
            const anchorIdx = track.indexOf(movingPt) - 1;
            if (anchorIdx >= 0 && track[anchorIdx].t > tripStart) {
              tripStart = track[anchorIdx].t;
            }
          }
        }
        const tripDuration = Math.max(0, vTime - tripStart);
        let tripKm = 0;
        if (track.length >= 2) {
          tripKm = getTrackDistKmBetween(tripStart, vTime);
        } else if (checkLat !== null && checkLng !== null) {
          const distM = getDistanceMeters(prevCoord[0], prevCoord[1], checkLat, checkLng);
          if (distM > 50 && distM < 200000) {
            tripKm = Number((distM / 1000).toFixed(1));
          }
        }
        const avgSpeed = tripDuration > 0 && tripKm > 0 ? Math.min(120, Math.round((tripKm / tripDuration) * 60)) : 0;

        if (tripKm > 0 || track.length === 0) {
          segs.push({
            k: 'trip',
            t0: tripStart,
            t1: vTime,
            km: tripKm,
            avg: avgSpeed,
            from: prevCoord,
            to: [vLat, vLng]
          });

          totalTripKm += tripKm;
          totalMovingMin += tripDuration;
        }
      }

      // Calculate authentic distance match to registered doctor/chemist location
      let matchM = null;
      let conf = 'low';
      let verify = 'UNMATCHED';
      if (checkLat !== null && checkLng !== null && visit.origLat && visit.origLng) {
        matchM = Math.round(getDistanceMeters(checkLat, checkLng, visit.origLat, visit.origLng));
        if (matchM <= 150) {
          verify = 'VERIFIED';
          conf = 'high';
        } else if (matchM <= 500) {
          verify = 'LIKELY';
          conf = 'medium';
        } else {
          verify = 'MISMATCH';
          conf = 'low';
        }
      } else if (checkLat !== null && checkLng !== null) {
        verify = 'UNMATCHED';
        conf = 'medium';
      }

      // Realistic stop duration (never fabricated 20/30/40m stacking on bulk-confirm!)
      const stopDuration = matchedCluster?.duration_mins
        ? Math.max(1, Math.min(180, matchedCluster.duration_mins))
        : (visit.visitDuration && visit.visitDuration > 0 ? Math.min(180, visit.visitDuration) : 5);
      const stopEnd = Math.min(1439, vTime + stopDuration);

      // 2. Stop Segment
      segs.push({
        k: 'stop',
        t0: vTime,
        t1: stopEnd,
        lat: vLat,
        lng: vLng,
        entity: visit.type,
        name: visit.name,
        place: visit.place,
        matchM,
        conf,
        verify,
        acc: matchedCluster ? 12 : (checkLat !== null ? 15 : null),
        dcr: {
          at: vTime,
          call: stopDuration,
          products: visit.products,
          sample: visit.samples,
          pob: visit.pob
        },
        note: checkLat === null
          ? 'No check-in GPS captured (plotted at master location)'
          : (verify === 'MISMATCH' && matchM !== null ? `Stop is ${(matchM / 1000).toFixed(1)} km from registered master location` : null)
      });

      stopIntervals.push([vTime, stopEnd]);
      prevCoord = [vLat, vLng];
      prevTime = vTime;
    });

    // If GPS clusters exist without matched visits (pure stationary wait > 15m), include in stopIntervals if no visits at all
    if (allVisits.length === 0 && gpsClusters.length > 0) {
      gpsClusters.forEach(cl => {
        const s0 = getMinuteOfDay(cl.start_time);
        const s1 = getMinuteOfDay(cl.end_time);
        if (s0 !== null && s1 !== null && s1 > s0) {
          stopIntervals.push([s0, s1]);
          segs.push({
            k: 'stop',
            t0: s0,
            t1: s1,
            lat: cl.lat,
            lng: cl.lng,
            entity: 'stationary',
            name: 'Stationary Stop',
            place: `${cl.duration_mins} min halt`,
            matchM: null,
            conf: 'medium',
            verify: 'LIKELY',
            acc: 15,
            dcr: null,
            note: `GPS stationary for ${cl.duration_mins} min`
          });
        }
      });
      segs.sort((a, b) => (a.t0 ?? 0) - (b.t0 ?? 0));
    }

    // Merge overlapping stop intervals so stopped time NEVER exceeds real elapsed time
    stopIntervals.sort((a, b) => a[0] - b[0]);
    const mergedIntervals = [];
    for (const [s0, s1] of stopIntervals) {
      if (mergedIntervals.length === 0) {
        mergedIntervals.push([s0, s1]);
      } else {
        const last = mergedIntervals[mergedIntervals.length - 1];
        if (s0 <= last[1]) {
          last[1] = Math.max(last[1], s1);
        } else {
          mergedIntervals.push([s0, s1]);
        }
      }
    }
    const totalStoppedMin = mergedIntervals.reduce((acc, [s0, s1]) => acc + Math.max(0, s1 - s0), 0);

    // End segment
    const attEndMin = (attendance?.last_punch_out && getISTDateStr(attendance.last_punch_out) === queryDate)
      ? getMinuteOfDay(attendance.last_punch_out)
      : null;
    const lastStopEnd = mergedIntervals.length > 0 ? mergedIntervals[mergedIntervals.length - 1][1] : prevTime;
    const lastPingTime = track.length > 0 ? track[track.length - 1].t : prevTime;
    const endTime = Math.max(effectiveStartTime, prevTime, lastStopEnd, lastPingTime, attEndMin ?? 0);

    if (endTime > prevTime) {
      const endCoord = track.length > 0 ? [track[track.length - 1].lat, track[track.length - 1].lng] : prevCoord;
      const tailKm = track.length >= 2
        ? getTrackDistKmBetween(prevTime, endTime)
        : 0;
      const tailDur = endTime - prevTime;
      if (tailKm > 0 || track.length === 0) {
        segs.push({
          k: 'trip',
          t0: prevTime,
          t1: endTime,
          km: tailKm,
          avg: tailDur > 0 && tailKm > 0 ? Math.min(120, Math.round((tailKm / tailDur) * 60)) : 0,
          from: prevCoord,
          to: endCoord
        });
        totalTripKm += tailKm;
        if (tailKm > 0) totalMovingMin += tailDur;
      }
    }

    const finalCoord = track.length > 0 ? [track[track.length - 1].lat, track[track.length - 1].lng] : prevCoord;
    segs.push({
      k: 'end',
      t0: endTime,
      t1: endTime,
      lat: finalCoord[0],
      lng: finalCoord[1],
      place: track.length > 0 ? 'Last GPS Point' : hqDisplay,
      note: attEndMin !== null ? 'Punch out · session ended' : 'Last tracked activity'
    });

    const finalKm = track.length >= 2
      ? Number((gpsTotalMeters / 1000).toFixed(1))
      : Number(totalTripKm.toFixed(1));
    const spanMinutes = Math.max(0, endTime - effectiveStartTime);
    const workMinutes = (attendance?.total_working_minutes && Number(attendance.total_working_minutes) > 0)
      ? Number(attendance.total_working_minutes)
      : spanMinutes;
    const boundedMovingMin = Math.min(totalMovingMin, spanMinutes);
    const boundedStoppedMin = Math.min(totalStoppedMin, spanMinutes);
    const coveragePct = spanMinutes > 0 && track.length > 0
      ? Math.min(100, Math.max(10, Math.round((track.length / Math.max(1, spanMinutes / 5)) * 100)))
      : 0;

    const roll = {
      km: finalKm,
      work: workMinutes,
      moving: boundedMovingMin,
      stopped: boundedStoppedMin,
      stops: allVisits.length > 0 ? allVisits.length : stopIntervals.length,
      doctors: doctorVisits.length,
      chemists: chemistVisits.length,
      stockists: stockistVisits.length,
      dcr: `${allVisits.length} / ${Math.max(allVisits.length, totalPlannedVisits)}`,
      first: effectiveStartTime,
      last: endTime,
      coverage: coveragePct,
      gapMin: track.length > 0 && coveragePct < 85 ? Math.round((100 - coveragePct) * 2) : 0,
      planned: hqDisplay,
      actual: `${hqDisplay} territory (${allVisits.length} confirmed calls)`,
      plannedCalls: Math.max(allVisits.length, totalPlannedVisits),
      achieved: allVisits.length
    };

    const payload = {
      user: {
        id: user.id,
        n: user.name,
        name: user.name,
        d: user.role || 'MSR',
        role: user.role || 'MSR',
        hq: hqName,
        mgr: 'HQ Manager',
        s: track.length > 0 || allVisits.length > 0 ? 'visiting' : 'offline',
        lat: finalCoord[0],
        lng: finalCoord[1],
        km: finalKm,
        vis: allVisits.length,
        dcr: roll.dcr,
        batt: track.length > 0 ? track[track.length - 1].batt : 85,
        net: track.length > 0 ? track[track.length - 1].net : '4G',
        gps: track.length > 0,
        dev: 'Registered Device'
      },
      date: queryDate,
      segs,
      track: track.length > 0 ? track : (
        segs.some(s => s.lat && s.lng)
          ? [{ t: effectiveStartTime, lat: startCoord[0], lng: startCoord[1], spd: 0, acc: 10, batt: 85, net: '4G' }]
          : []
      ),
      roll
    };

    res.json({
      success: true,
      ...payload,
      data: payload
    });

  } catch (error) {
    console.error('Error in getUserDayTimeline:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to generate user day timeline'
    });
  }
};

const getUserLocationHistory = async (req, res) => {
  try {
    const { userId } = req.params;
    const { startDate, endDate, limit = 100 } = req.query;

    const sequelize = req.app.get('sequelize');

    const locations = await sequelize.query(
      `
      SELECT 
        obt.id,
        COALESCE(obt.user_id, (obt.payload->>'user_id')::uuid, ud.user_id) as user_id,
        (obt.payload->>'latitude')::numeric as latitude,
        (obt.payload->>'longitude')::numeric as longitude,
        COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as timestamp,
        (obt.payload->>'accuracy')::numeric as accuracy,
        (obt.payload->>'battery_level')::numeric as battery_level,
        (obt.payload->>'network_type')::text as network_type,
        obt.created_at_utc as created_at
      FROM offline_bg_tracking obt
      LEFT JOIN user_devices ud ON (
        (ud.device_id = obt.device_id AND obt.device_id IS NOT NULL AND obt.device_id != '')
        OR (ud.android_id = obt.device_id AND obt.device_id IS NOT NULL AND obt.device_id != '')
      )
      WHERE (obt.user_id = :userId OR (obt.payload->>'user_id')::uuid = :userId OR ud.user_id = :userId)
        AND obt.payload->>'latitude' IS NOT NULL
        AND obt.payload->>'longitude' IS NOT NULL
        ${startDate ? 'AND COALESCE((obt.payload->>\'timestamp_utc\')::timestamp with time zone, obt.created_at_utc) >= :startDate' : ''}
        ${endDate ? 'AND COALESCE((obt.payload->>\'timestamp_utc\')::timestamp with time zone, obt.created_at_utc) <= :endDate' : ''}
      ORDER BY timestamp DESC
      LIMIT :limit
      `,
      {
        replacements: { 
          userId, 
          startDate: startDate ? new Date(startDate) : null, 
          endDate: endDate ? new Date(endDate) : null, 
          limit: parseInt(limit) 
        },
        type: sequelize.QueryTypes.SELECT
      }
    );

    // Spatial filtering to remove stationary jitter (< 15 meters)
    const cleanedLocations = filterGPSJitter(
      locations.map(loc => ({
        ...loc,
        lat: parseFloat(loc.latitude),
        lng: parseFloat(loc.longitude)
      })),
      15
    );

    res.json({
      success: true,
      data: cleanedLocations,
      count: cleanedLocations.length,
      raw_count: locations.length
    });

  } catch (error) {
    console.error('Error fetching location history:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch location history'
    });
  }
};

const getUserRouteData = async (req, res) => {
  try {
    const { userId } = req.params;
    const { hours = 12, date } = req.query;

    const models = req.app.get('models');
    const { User } = models;
    const sequelize = req.app.get('sequelize');

    const user = await User.findByPk(userId, {
      attributes: ['id', 'name', 'email', 'role', 'employee_code']
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    let startTime, endTime;
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      startTime = new Date(`${date}T00:00:00+05:30`);
      endTime = new Date(`${date}T23:59:59.999+05:30`);
    } else {
      endTime = new Date();
      startTime = new Date(endTime.getTime() - (Number(hours) * 60 * 60 * 1000));
    }

    const users = await User.findAll({
      where: { is_active: true },
      attributes: ['id', 'name', 'email', 'role', 'employee_code'],
      order: [['name', 'ASC']]
    });

    let rawPoints = await sequelize.query(
      `
      SELECT 
        lp.user_id,
        COALESCE(lp.session_id, lp.device_id, 'unknown') as session_or_device,
        lp.latitude,
        lp.longitude,
        lp.device_time_utc as timestamp,
        lp.accuracy_m as accuracy,
        lp.battery_pct as battery_level,
        lp.network_type
      FROM location_pings lp
      WHERE lp.user_id::text = :userId
        AND lp.latitude IS NOT NULL AND lp.longitude IS NOT NULL
        AND lp.latitude != 0 AND lp.longitude != 0
        AND lp.device_time_utc >= :startTime AND lp.device_time_utc <= :endTime

      UNION ALL

      SELECT 
        COALESCE(
          obt.user_id::text, 
          (obt.payload->>'user_id'), 
          ud.user_id::text
        )::uuid as user_id,
        COALESCE((obt.payload->>'tracking_session_id'), obt.device_id, (obt.payload->>'device_id'), 'unknown') as session_or_device,
        (obt.payload->>'latitude')::numeric as latitude,
        (obt.payload->>'longitude')::numeric as longitude,
        COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as timestamp,
        (obt.payload->>'accuracy')::numeric as accuracy,
        (obt.payload->>'battery_level')::numeric as battery_level,
        (obt.payload->>'network_type')::text as network_type
      FROM offline_bg_tracking obt
      LEFT JOIN user_devices ud ON (
           (obt.device_id IS NOT NULL AND obt.device_id != '' AND (ud.device_id = obt.device_id OR ud.android_id = obt.device_id))
        OR (obt.payload->>'device_id' IS NOT NULL AND (ud.device_id = (obt.payload->>'device_id') OR ud.android_id = (obt.payload->>'device_id')))
      ) AND ud.status = 'ACTIVE'
      WHERE (obt.user_id::text = :userId OR (obt.payload->>'user_id') = :userId OR ud.user_id::text = :userId)
        AND obt.payload->>'latitude' IS NOT NULL 
        AND obt.payload->>'longitude' IS NOT NULL
        AND (obt.payload->>'latitude')::numeric != 0
        AND (obt.payload->>'longitude')::numeric != 0
        AND COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) >= :startTime
        AND COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) <= :endTime
      ORDER BY timestamp ASC
      `,
      {
        replacements: { userId, startTime, endTime },
        type: sequelize.QueryTypes.SELECT
      }
    );

    if (rawPoints.length === 0 && !date) {
      rawPoints = await sequelize.query(
        `
        SELECT 
          COALESCE(
            obt.user_id::text, 
            (obt.payload->>'user_id'), 
            ud.user_id::text,
            visit_u.user_id::text
          )::uuid as user_id,
          COALESCE((obt.payload->>'tracking_session_id'), obt.device_id, (obt.payload->>'device_id'), 'unknown') as session_or_device,
          (obt.payload->>'latitude')::numeric as latitude,
          (obt.payload->>'longitude')::numeric as longitude,
          COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as timestamp,
          (obt.payload->>'accuracy')::numeric as accuracy,
          (obt.payload->>'battery_level')::numeric as battery_level,
          (obt.payload->>'network_type')::text as network_type
        FROM offline_bg_tracking obt
        LEFT JOIN LATERAL (
          SELECT user_id 
          FROM user_devices 
          WHERE (device_id = obt.device_id AND obt.device_id IS NOT NULL AND obt.device_id != '')
             OR (android_id = obt.device_id AND obt.device_id IS NOT NULL AND obt.device_id != '')
             OR (device_id = (obt.payload->>'device_id') AND (obt.payload->>'device_id') IS NOT NULL)
             OR (android_id = (obt.payload->>'device_id') AND (obt.payload->>'device_id') IS NOT NULL)
          ORDER BY (status = 'ACTIVE') DESC, last_login DESC NULLS LAST, created_at DESC
          LIMIT 1
        ) ud ON true
        LEFT JOIN LATERAL (
          SELECT user_id FROM (
            SELECT user_id, date, latitude, longitude, created_at FROM doctor_visits WHERE latitude IS NOT NULL
            UNION ALL
            SELECT user_id, date, latitude, longitude, created_at FROM chemist_visits WHERE latitude IS NOT NULL
            UNION ALL
            SELECT user_id, date, latitude, longitude, created_at FROM stockist_visits WHERE latitude IS NOT NULL
          ) v
          WHERE ABS(v.latitude - (obt.payload->>'latitude')::numeric) < 0.25
            AND ABS(v.longitude - (obt.payload->>'longitude')::numeric) < 0.25
          ORDER BY (v.date = (COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc))::date) DESC, v.created_at DESC
          LIMIT 1
        ) visit_u ON true
        WHERE (obt.user_id::text = :userId OR (obt.payload->>'user_id') = :userId OR ud.user_id::text = :userId OR visit_u.user_id::text = :userId)
          AND obt.payload->>'latitude' IS NOT NULL 
          AND obt.payload->>'longitude' IS NOT NULL
        ORDER BY timestamp ASC
        LIMIT 2000
        `,
        {
          replacements: { userId },
          type: sequelize.QueryTypes.SELECT
        }
      );
    }

    const routeData = rawPoints.filter(loc => loc.user_id === userId);

    const handshakePoints = await sequelize.query(
      `
      SELECT 
        handshake_user_lat as latitude,
        handshake_user_lng as longitude,
        handshake_time as timestamp,
        50 as accuracy,
        100 as battery_level,
        'Handshake' as network_type
      FROM tour_plan_days
      WHERE handshake_verified_by_user_id = :userId
        AND handshake_user_lat IS NOT NULL 
        AND handshake_user_lng IS NOT NULL
        AND handshake_time >= :startTime
        AND handshake_time <= :endTime
      ORDER BY handshake_time ASC
      `,
      {
        replacements: { userId, startTime, endTime },
        type: sequelize.QueryTypes.SELECT
      }
    );

    const allPoints = [...routeData, ...handshakePoints];

    let formattedRoute = allPoints.map(pt => ({
      lat: parseFloat(pt.latitude),
      lng: parseFloat(pt.longitude),
      timestamp: pt.timestamp,
      accuracy: pt.accuracy ? parseFloat(pt.accuracy) : 10,
      battery_level: pt.battery_level ? parseFloat(pt.battery_level) : 100,
      network_type: pt.network_type || 'GPS'
    }));

    formattedRoute.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    if (formattedRoute.length === 0) {
      const visitPoints = await sequelize.query(
        `
        SELECT 
          latitude as lat,
          longitude as lng,
          created_at as timestamp,
          30 as accuracy,
          100 as battery_level,
          'Visit Check-in' as network_type
        FROM (
          SELECT user_id, latitude, longitude, created_at FROM doctor_visits WHERE user_id = :userId AND latitude IS NOT NULL AND created_at >= :startTime AND created_at <= :endTime
          UNION ALL
          SELECT user_id, latitude, longitude, created_at FROM chemist_visits WHERE user_id = :userId AND latitude IS NOT NULL AND created_at >= :startTime AND created_at <= :endTime
          UNION ALL
          SELECT user_id, latitude, longitude, created_at FROM stockist_visits WHERE user_id = :userId AND latitude IS NOT NULL AND created_at >= :startTime AND created_at <= :endTime
        ) visits
        ORDER BY created_at ASC
        `,
        {
          replacements: { userId, startTime, endTime },
          type: sequelize.QueryTypes.SELECT
        }
      );

      formattedRoute = visitPoints.map(pt => ({
        lat: parseFloat(pt.lat),
        lng: parseFloat(pt.lng),
        timestamp: pt.timestamp,
        accuracy: 30,
        battery_level: 100,
        network_type: 'Visit Check-in'
      }));

      formattedRoute.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    }

    // 1. Fetch any Doctor/Chemist/Stockist visits logged by this user in this time window
    let userVisits = [];
    try {
      userVisits = await sequelize.query(
        `
        SELECT 
          v.id,
          v.name,
          v.type,
          v.latitude,
          v.longitude,
          v.created_at
        FROM (
          SELECT 
            dv.id, 
            COALESCE(doc.name, 'Doctor Visit') as name, 
            'DOCTOR_VISIT' as type, 
            dv.latitude, 
            dv.longitude, 
            dv.created_at
          FROM doctor_visits dv
          LEFT JOIN doctors doc ON doc.id = dv.doctor_id
          WHERE dv.user_id = :userId AND dv.created_at >= :startTime AND dv.created_at <= :endTime

          UNION ALL

          SELECT 
            cv.id, 
            COALESCE(chm.name, 'Chemist Visit') as name, 
            'CHEMIST_VISIT' as type, 
            cv.latitude, 
            cv.longitude, 
            cv.created_at
          FROM chemist_visits cv
          LEFT JOIN chemists chm ON chm.id = cv.chemist_id
          WHERE cv.user_id = :userId AND cv.created_at >= :startTime AND cv.created_at <= :endTime

          UNION ALL

          SELECT 
            sv.id, 
            COALESCE(stk.name, 'Stockist Visit') as name, 
            'STOCKIST_VISIT' as type, 
            sv.latitude, 
            sv.longitude, 
            sv.created_at
          FROM stockist_visits sv
          LEFT JOIN stockists stk ON stk.id = sv.stockist_id
          WHERE sv.user_id = :userId AND sv.created_at >= :startTime AND sv.created_at <= :endTime
        ) v
        WHERE v.latitude IS NOT NULL AND v.longitude IS NOT NULL
        ORDER BY v.created_at ASC
        `,
        {
          replacements: { userId, startTime, endTime },
          type: sequelize.QueryTypes.SELECT
        }
      );
    } catch (visitErr) {
      console.warn('userVisits query notice:', visitErr.message);
    }

    // 2. Accuracy quality cutoff: discard satellite drift readings > 75 meters
    const accuratePoints = filterGPSAccuracy(formattedRoute, 75);

    // 3. Detect stationary stops (>= 15 mins) & collapse drift dots into single median stop badge
    const { stops, collapsedRoute } = detectStopsAndCollapseJitter(accuratePoints, userVisits, 100, 15);

    // 4. Remove micro-drift between moving points (< 20 meters) and ping-pong reversals
    const cleanedPoints = filterGPSJitter(collapsedRoute, 20);

    // 5. Snap to Roads (Map Matching via OSRM with automatic fallback)
    const snapResult = await snapRouteToRoads(cleanedPoints);

    res.json({
      success: true,
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          employee_code: user.employee_code
        },
        route: snapResult.route,
        stops: stops,
        source: snapResult.source,
        confidence: snapResult.confidence || null,
        metadata: {
          raw_points: formattedRoute.length,
          accurate_points: accuratePoints.length,
          cleaned_points: cleanedPoints.length,
          stops_count: stops.length,
          total_points: snapResult.route.length,
          start_time: startTime.toISOString(),
          end_time: endTime.toISOString(),
          hours: hours,
          source: snapResult.source
        }
      }
    });

  } catch (error) {
    console.error('Error fetching user route data:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch user route data'
    });
  }
};

const getAllUsersRouteData = async (req, res) => {
  try {
    const { hours = 12, date } = req.query;
    const models = req.app.get('models');
    const { User } = models;
    const sequelize = req.app.get('sequelize');

    const users = await User.findAll({
      where: { is_active: true },
      attributes: ['id', 'name', 'email', 'role', 'employee_code']
    });

    if (users.length === 0) {
      return res.json({
        success: true,
        data: [],
        metadata: { total_users: 0, total_points: 0 }
      });
    }

    let startTime, endTime;
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      startTime = new Date(`${date}T00:00:00+05:30`);
      endTime = new Date(`${date}T23:59:59.999+05:30`);
    } else {
      endTime = new Date();
      startTime = new Date(endTime.getTime() - (Number(hours) * 60 * 60 * 1000));
    }

    // Primary Query: Fetch route points from offline_bg_tracking within time window (joining user_devices)
    let routeData = await sequelize.query(
      `
      SELECT 
        COALESCE(
          obt.user_id::text, 
          (obt.payload->>'user_id'), 
          ud.user_id::text
        )::uuid as user_id,
        COALESCE((obt.payload->>'tracking_session_id'), obt.device_id, (obt.payload->>'device_id'), 'unknown') as session_or_device,
        (obt.payload->>'latitude')::numeric as latitude,
        (obt.payload->>'longitude')::numeric as longitude,
        COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as timestamp,
        (obt.payload->>'accuracy')::numeric as accuracy,
        (obt.payload->>'battery_level')::numeric as battery_level,
        (obt.payload->>'network_type')::text as network_type
      FROM offline_bg_tracking obt
      LEFT JOIN user_devices ud ON (
           (obt.device_id IS NOT NULL AND obt.device_id != '' AND (ud.device_id = obt.device_id OR ud.android_id = obt.device_id))
        OR (obt.payload->>'device_id' IS NOT NULL AND (ud.device_id = (obt.payload->>'device_id') OR ud.android_id = (obt.payload->>'device_id')))
      ) AND ud.status = 'ACTIVE'
      WHERE obt.payload->>'latitude' IS NOT NULL 
        AND obt.payload->>'longitude' IS NOT NULL
        AND (obt.payload->>'latitude')::numeric != 0
        AND (obt.payload->>'longitude')::numeric != 0
        AND COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) >= :startTime
        AND COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) <= :endTime
      ORDER BY timestamp ASC
      `,
      {
        replacements: { startTime, endTime },
        type: sequelize.QueryTypes.SELECT
      }
    );

    // Fallback: If 0 points found in last N hours and NOT filtering by specific date, fetch historical location points with limit
    if (routeData.length === 0 && !date) {
      routeData = await sequelize.query(
        `
        SELECT 
          COALESCE(
            obt.user_id::text, 
            (obt.payload->>'user_id'), 
            ud.user_id::text
          )::uuid as user_id,
          COALESCE((obt.payload->>'tracking_session_id'), obt.device_id, (obt.payload->>'device_id'), 'unknown') as session_or_device,
          (obt.payload->>'latitude')::numeric as latitude,
          (obt.payload->>'longitude')::numeric as longitude,
          COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as timestamp,
          (obt.payload->>'accuracy')::numeric as accuracy,
          (obt.payload->>'battery_level')::numeric as battery_level,
          (obt.payload->>'network_type')::text as network_type
        FROM offline_bg_tracking obt
        LEFT JOIN user_devices ud ON (
             (obt.device_id IS NOT NULL AND obt.device_id != '' AND (ud.device_id = obt.device_id OR ud.android_id = obt.device_id))
          OR (obt.payload->>'device_id' IS NOT NULL AND (ud.device_id = (obt.payload->>'device_id') OR ud.android_id = (obt.payload->>'device_id')))
        ) AND ud.status = 'ACTIVE'
        WHERE obt.payload->>'latitude' IS NOT NULL 
          AND obt.payload->>'longitude' IS NOT NULL
          AND (obt.payload->>'latitude')::numeric != 0
          AND (obt.payload->>'longitude')::numeric != 0
        ORDER BY timestamp ASC
        LIMIT 1000
        `,
        { type: sequelize.QueryTypes.SELECT }
      );
    }

    // Also include Handshake location points from tour_plan_days
    const handshakePoints = await sequelize.query(
      `
      SELECT 
        handshake_verified_by_user_id as user_id,
        'handshake' as session_or_device,
        handshake_user_lat as latitude,
        handshake_user_lng as longitude,
        handshake_time as timestamp,
        50 as accuracy,
        100 as battery_level,
        'Handshake' as network_type
      FROM tour_plan_days
      WHERE handshake_user_lat IS NOT NULL 
        AND handshake_user_lng IS NOT NULL
        AND handshake_time >= :startTime
        AND handshake_time <= :endTime
      ORDER BY handshake_time ASC
      `,
      {
        replacements: { startTime, endTime },
        type: sequelize.QueryTypes.SELECT
      }
    );

    const userRouteMap = {};
    const allRecords = [...routeData, ...handshakePoints];

    allRecords.forEach(loc => {
      if (loc.user_id && loc.latitude && loc.longitude) {
        if (!userRouteMap[loc.user_id]) {
          userRouteMap[loc.user_id] = [];
        }
        userRouteMap[loc.user_id].push({
          lat: parseFloat(loc.latitude),
          lng: parseFloat(loc.longitude),
          timestamp: loc.timestamp,
          accuracy: loc.accuracy ? parseFloat(loc.accuracy) : 10,
          battery_level: loc.battery_level ? parseFloat(loc.battery_level) : 100,
          network_type: loc.network_type || 'GPS'
        });
      }
    });

    // Query Doctor/Chemist/Stockist visit locations for users with 0 route points
    const userVisitLocations = await sequelize.query(
      `
      SELECT 
        user_id,
        latitude as lat,
        longitude as lng,
        created_at as timestamp,
        30 as accuracy,
        100 as battery_level,
        'Visit Check-in' as network_type
      FROM (
        SELECT user_id, latitude, longitude, created_at FROM doctor_visits WHERE latitude IS NOT NULL AND created_at >= :startTime AND created_at <= :endTime
        UNION ALL
        SELECT user_id, latitude, longitude, created_at FROM chemist_visits WHERE latitude IS NOT NULL AND created_at >= :startTime AND created_at <= :endTime
        UNION ALL
        SELECT user_id, latitude, longitude, created_at FROM stockist_visits WHERE latitude IS NOT NULL AND created_at >= :startTime AND created_at <= :endTime
      ) visits
      ORDER BY user_id, created_at ASC
      `,
      {
        replacements: { startTime, endTime },
        type: sequelize.QueryTypes.SELECT
      }
    );

    userVisitLocations.forEach(loc => {
      if (loc.user_id && (!userRouteMap[loc.user_id] || userRouteMap[loc.user_id].length === 0)) {
        if (!userRouteMap[loc.user_id]) userRouteMap[loc.user_id] = [];
        userRouteMap[loc.user_id].push({
          lat: parseFloat(loc.lat),
          lng: parseFloat(loc.lng),
          timestamp: loc.timestamp,
          accuracy: 30,
          battery_level: 100,
          network_type: 'Visit Check-in'
        });
      }
    });

    // Spatial filtering, accuracy cutoff (75m), and stop detection for each user
    const MAX_POINTS_PER_USER = 200;
    const userStopsMap = {};

    Object.keys(userRouteMap).forEach(uid => {
      if (userRouteMap[uid]) {
        let pts = userRouteMap[uid];
        pts.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

        // 1. Accuracy cutoff: discard satellite drift readings > 75 meters
        const accurate = filterGPSAccuracy(pts, 75);

        // 2. Detect stationary stops (>= 15 mins) & collapse drift dots into single median stop badge
        const { stops, collapsedRoute } = detectStopsAndCollapseJitter(accurate, [], 100, 15);
        userStopsMap[uid] = stops;

        // 3. Remove micro-drift (< 20 meters) and ping-pong reversals
        let cleaned = filterGPSJitter(collapsedRoute, 20);

        if (cleaned.length > MAX_POINTS_PER_USER) {
          const sampled = [cleaned[0]];
          const step = (cleaned.length - 2) / (MAX_POINTS_PER_USER - 2);
          for (let i = 1; i < MAX_POINTS_PER_USER - 1; i++) {
            const index = Math.floor(i * step);
            if (cleaned[index]) sampled.push(cleaned[index]);
          }
          sampled.push(cleaned[cleaned.length - 1]);
          userRouteMap[uid] = sampled;
        } else {
          userRouteMap[uid] = cleaned;
        }
      }
    });

    // Fetch active device mappings
    const activeDevices = await sequelize.query(
      `SELECT user_id, device_id FROM user_devices WHERE status = 'ACTIVE'`,
      { type: sequelize.QueryTypes.SELECT }
    );
    const deviceMap = {};
    activeDevices.forEach(d => {
      if (d.user_id) {
        deviceMap[d.user_id] = d.device_id;
      }
    });

    const usersWithRoutes = users
      .filter(user => userRouteMap[user.id] && userRouteMap[user.id].length > 0)
      .map(user => ({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          employee_code: user.employee_code,
          device_id: deviceMap[user.id] || null
        },
        route: userRouteMap[user.id],
        stops: userStopsMap[user.id] || [],
        total_points: userRouteMap[user.id].length
      }));

    res.json({
      success: true,
      data: usersWithRoutes,
      metadata: {
        total_users: usersWithRoutes.length,
        total_points: routeData.length + handshakePoints.length,
        start_time: startTime.toISOString(),
        end_time: endTime.toISOString(),
        hours: hours
      }
    });

  } catch (error) {
    console.error('Error fetching all users route data:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch users route data'
    });
  }
};

// Short-TTL cache for device registry list per tenant/database (TTL: 30 seconds)
const devicesListCache = new Map();
const invalidateDevicesListCache = (req) => {
  const key = req?.tenantSlug || req?.headers?.['x-tenant-id'] || req?.app?.get('sequelize')?.config?.database || 'default';
  devicesListCache.delete(key);
  devicesListCache.delete('default');
};

const getDevicesList = async (req, res) => {
  try {
    const sequelize = req.tenantSequelize || req.app.get('sequelize');
    const models = req.db || req.app.get('models');
    const { User, UserDevice } = models || {};

    const cacheKey = req?.tenantSlug || req?.headers?.['x-tenant-id'] || sequelize?.config?.database || 'default';
    const cached = devicesListCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < 30000)) {
      return res.json(cached.body);
    }

    // Step 1: Discover distinct device_ids using B-tree index skip-scans (ms instead of full table scan)
    const [obtDistinct, lpDistinct, regDevices, compDevices] = await Promise.all([
      sequelize.query(
        `
        WITH RECURSIVE t AS (
          (SELECT device_id FROM offline_bg_tracking WHERE device_id IS NOT NULL AND device_id != '' ORDER BY device_id LIMIT 1)
          UNION ALL
          SELECT (
            SELECT obt.device_id
            FROM offline_bg_tracking obt
            WHERE obt.device_id > t.device_id
            ORDER BY obt.device_id
            LIMIT 1
          )
          FROM t
          WHERE t.device_id IS NOT NULL
        )
        SELECT device_id FROM t WHERE device_id IS NOT NULL
        `,
        { type: sequelize.QueryTypes.SELECT }
      ).catch(() => []),
      sequelize.query(
        `
        WITH RECURSIVE t AS (
          (SELECT device_id FROM location_pings WHERE device_id IS NOT NULL AND device_id != '' ORDER BY device_id LIMIT 1)
          UNION ALL
          SELECT (
            SELECT lp.device_id
            FROM location_pings lp
            WHERE lp.device_id > t.device_id
            ORDER BY lp.device_id
            LIMIT 1
          )
          FROM t
          WHERE t.device_id IS NOT NULL
        )
        SELECT device_id FROM t WHERE device_id IS NOT NULL
        `,
        { type: sequelize.QueryTypes.SELECT }
      ).catch(() => []),
      UserDevice
        ? UserDevice.findAll({
            attributes: ['device_id', 'android_id', 'user_id', 'device_name', 'device_type', 'manufacturer', 'model', 'status', 'last_login'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([]),
      sequelize.query(
        `SELECT company_device_id, android_id, serial_number, imei_1, brand, model FROM company_devices`,
        { type: sequelize.QueryTypes.SELECT }
      ).catch(() => [])
    ]);

    const udByDevId = new Map();
    regDevices.forEach((ud) => {
      if (ud.device_id) udByDevId.set(String(ud.device_id), ud);
      if (ud.android_id) udByDevId.set(String(ud.android_id), ud);
    });

    const cdByDevId = new Map();
    compDevices.forEach((cd) => {
      [cd.company_device_id, cd.android_id, cd.serial_number, cd.imei_1]
        .filter(Boolean)
        .forEach((key) => cdByDevId.set(String(key), cd));
    });

    const allDeviceIdSet = new Set();
    obtDistinct.forEach((r) => r?.device_id && allDeviceIdSet.add(String(r.device_id)));
    lpDistinct.forEach((r) => r?.device_id && allDeviceIdSet.add(String(r.device_id)));
    regDevices.forEach((ud) => ud?.device_id && allDeviceIdSet.add(String(ud.device_id)));

    const uniqueDeviceIds = Array.from(allDeviceIdSet);

    // Step 2: Fetch latest telemetry + index-only count per device via LATERAL LIMIT 1 on (device_id, created_at_utc DESC)
    let telemetryRows = [];
    if (uniqueDeviceIds.length > 0) {
      telemetryRows = await sequelize.query(
        `
        SELECT
          d.device_id,
          COALESCE(obt_cnt.cnt, 0) + COALESCE(lp_cnt.cnt, 0) as total_points,
          COALESCE(obt_latest.last_seen, lp_latest.last_seen) as last_seen,
          COALESCE(obt_first.first_seen, lp_latest.last_seen) as first_seen,
          obt_latest.obt_user_id,
          obt_latest.payload_user_id,
          lp_latest.lp_user_id,
          COALESCE(obt_latest.last_latitude, lp_latest.last_latitude) as last_latitude,
          COALESCE(obt_latest.last_longitude, lp_latest.last_longitude) as last_longitude,
          COALESCE(obt_latest.last_speed, lp_latest.last_speed) as last_speed,
          COALESCE(obt_latest.last_accuracy, lp_latest.last_accuracy) as last_accuracy,
          COALESCE(obt_latest.last_battery_level, lp_latest.last_battery_level) as last_battery_level,
          COALESCE(obt_latest.last_network_type, lp_latest.last_network_type) as last_network_type
        FROM unnest(ARRAY[:deviceIds]::text[]) AS d(device_id)
        LEFT JOIN LATERAL (
          SELECT
            obt.user_id::text as obt_user_id,
            obt.payload->>'user_id' as payload_user_id,
            COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as last_seen,
            (obt.payload->>'latitude')::numeric as last_latitude,
            (obt.payload->>'longitude')::numeric as last_longitude,
            (obt.payload->>'speed')::numeric as last_speed,
            (obt.payload->>'accuracy')::numeric as last_accuracy,
            (obt.payload->>'battery_level')::numeric as last_battery_level,
            (obt.payload->>'network_type')::text as last_network_type
          FROM offline_bg_tracking obt
          WHERE obt.device_id = d.device_id
          ORDER BY obt.created_at_utc DESC
          LIMIT 1
        ) obt_latest ON true
        LEFT JOIN LATERAL (
          SELECT created_at_utc as first_seen
          FROM offline_bg_tracking obt
          WHERE obt.device_id = d.device_id
          ORDER BY obt.created_at_utc ASC
          LIMIT 1
        ) obt_first ON true
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int as cnt
          FROM offline_bg_tracking obt
          WHERE obt.device_id = d.device_id
        ) obt_cnt ON true
        LEFT JOIN LATERAL (
          SELECT
            lp.user_id::text as lp_user_id,
            lp.device_time_utc as last_seen,
            lp.latitude as last_latitude,
            lp.longitude as last_longitude,
            lp.speed_mps as last_speed,
            lp.accuracy_m as last_accuracy,
            lp.battery_pct as last_battery_level,
            lp.network_type as last_network_type
          FROM location_pings lp
          WHERE lp.device_id = d.device_id
          ORDER BY lp.device_time_utc DESC
          LIMIT 1
        ) lp_latest ON true
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int as cnt
          FROM location_pings lp
          WHERE lp.device_id = d.device_id
        ) lp_cnt ON true
        `,
        {
          replacements: { deviceIds: uniqueDeviceIds },
          type: sequelize.QueryTypes.SELECT
        }
      ).catch(async () => {
        // Fallback without location_pings if that table doesn't exist on a tenant
        return sequelize.query(
          `
          SELECT
            d.device_id,
            COALESCE(obt_cnt.cnt, 0) as total_points,
            obt_latest.last_seen,
            obt_first.first_seen,
            obt_latest.obt_user_id,
            obt_latest.payload_user_id,
            NULL::text as lp_user_id,
            obt_latest.last_latitude,
            obt_latest.last_longitude,
            obt_latest.last_speed,
            obt_latest.last_accuracy,
            obt_latest.last_battery_level,
            obt_latest.last_network_type
          FROM unnest(ARRAY[:deviceIds]::text[]) AS d(device_id)
          LEFT JOIN LATERAL (
            SELECT
              obt.user_id::text as obt_user_id,
              obt.payload->>'user_id' as payload_user_id,
              COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as last_seen,
              (obt.payload->>'latitude')::numeric as last_latitude,
              (obt.payload->>'longitude')::numeric as last_longitude,
              (obt.payload->>'speed')::numeric as last_speed,
              (obt.payload->>'accuracy')::numeric as last_accuracy,
              (obt.payload->>'battery_level')::numeric as last_battery_level,
              (obt.payload->>'network_type')::text as last_network_type
            FROM offline_bg_tracking obt
            WHERE obt.device_id = d.device_id
            ORDER BY obt.created_at_utc DESC
            LIMIT 1
          ) obt_latest ON true
          LEFT JOIN LATERAL (
            SELECT created_at_utc as first_seen
            FROM offline_bg_tracking obt
            WHERE obt.device_id = d.device_id
            ORDER BY obt.created_at_utc ASC
            LIMIT 1
          ) obt_first ON true
          LEFT JOIN LATERAL (
            SELECT COUNT(*)::int as cnt
            FROM offline_bg_tracking obt
            WHERE obt.device_id = d.device_id
          ) obt_cnt ON true
          `,
          { replacements: { deviceIds: uniqueDeviceIds }, type: sequelize.QueryTypes.SELECT }
        );
      });
    }

    const mergedDevices = telemetryRows.map((row) => {
      const ud = udByDevId.get(String(row.device_id)) || null;
      const cd = cdByDevId.get(String(row.device_id)) || null;
      const rawUserId = ud?.user_id || row.lp_user_id || row.payload_user_id || row.obt_user_id || null;
      return {
        device_id: row.device_id,
        user_id: rawUserId ? String(rawUserId) : null,
        total_points: row.total_points || 0,
        first_seen: row.first_seen || ud?.last_login || null,
        last_seen: row.last_seen || ud?.last_login || null,
        last_latitude: row.last_latitude,
        last_longitude: row.last_longitude,
        last_speed: row.last_speed,
        last_accuracy: row.last_accuracy,
        last_battery_level: row.last_battery_level,
        last_network_type: row.last_network_type,
        device_name: ud?.device_name || null,
        device_type: ud?.device_type || null,
        manufacturer: ud?.manufacturer || null,
        model: ud?.model || null,
        binding_status: ud?.status || null,
        company_device_id: cd?.company_device_id || null,
        cd_brand: cd?.brand || null,
        cd_model: cd?.model || null,
        cd_serial: cd?.serial_number || null
      };
    }).sort((a, b) => new Date(b.last_seen || 0) - new Date(a.last_seen || 0));

    const userIds = [...new Set(mergedDevices.map(d => d.user_id).filter(Boolean))];
    const usersMap = {};
    if (userIds.length > 0 && User) {
      const users = await User.findAll({
        where: { id: userIds },
        attributes: ['id', 'name', 'email', 'role', 'employee_code'],
        raw: true
      });
      users.forEach(u => { usersMap[String(u.id)] = u; });
    }

    const nowMs = Date.now();
    const formattedDevices = mergedDevices.map(d => {
      const u = d.user_id ? usersMap[String(d.user_id)] : null;
      const lastSeenDate = d.last_seen ? new Date(d.last_seen) : null;
      const diffMinutes = lastSeenDate && !isNaN(lastSeenDate.getTime())
        ? Math.floor((nowMs - lastSeenDate.getTime()) / (1000 * 60))
        : null;

      const detectedModel = d.cd_model || d.model || (d.device_name && d.device_name !== 'Unknown Device' ? d.device_name : null) || 'Android Tablet/Mobile';
      const detectedManufacturer = d.cd_brand || d.manufacturer || 'Samsung';

      return {
        device_id: d.device_id,
        company_device_id: d.company_device_id || null,
        serial_number: d.cd_serial || null,
        manufacturer: detectedManufacturer,
        model: detectedModel,
        device_name: d.device_name || `${detectedManufacturer} ${detectedModel}`,
        user_id: d.user_id,
        user_name: u ? u.name : 'Unassigned Device',
        user_email: u ? u.email : null,
        employee_code: u ? u.employee_code : null,
        user_role: u ? u.role : null,
        total_points: parseInt(d.total_points || 0, 10),
        first_seen: d.first_seen,
        last_seen: d.last_seen,
        minutes_ago: diffMinutes,
        is_active_now: diffMinutes !== null && diffMinutes <= 30,
        last_coordinate: {
          latitude: d.last_latitude ? parseFloat(d.last_latitude) : null,
          longitude: d.last_longitude ? parseFloat(d.last_longitude) : null,
          speed: d.last_speed ? parseFloat(d.last_speed) : 0,
          accuracy: d.last_accuracy ? parseFloat(d.last_accuracy) : 10,
          battery_level: d.last_battery_level ? parseFloat(d.last_battery_level) : 100,
          network_type: d.last_network_type || 'GPS'
        },
        device_type: d.device_type,
        binding_status: d.binding_status || (u ? 'AUTO_MATCHED' : 'UNASSIGNED')
      };
    });

    const responseBody = {
      success: true,
      data: formattedDevices,
      metadata: {
        total_devices: formattedDevices.length,
        active_now: formattedDevices.filter(d => d.is_active_now).length,
        unassigned: formattedDevices.filter(d => !d.user_id).length
      }
    };

    devicesListCache.set(cacheKey, { timestamp: Date.now(), body: responseBody });
    res.json(responseBody);

  } catch (error) {
    console.error('Error in getDevicesList:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const bindDeviceToUser = async (req, res) => {
  try {
    const { device_id, user_id } = req.body;
    if (!device_id || !user_id) {
      return res.status(400).json({ success: false, message: 'device_id and user_id are required' });
    }

    const models = req.db || req.app.get('models');
    const { UserDevice, User } = models;

    const targetUser = await User.findByPk(user_id);
    if (!targetUser) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    let [device, created] = await UserDevice.findOrCreate({
      where: { device_id },
      defaults: {
        user_id,
        device_id,
        android_id: device_id,
        status: 'ACTIVE',
        is_active: true,
        last_login: new Date()
      }
    });

    if (!created) {
      await device.update({
        user_id,
        status: 'ACTIVE',
        is_active: true,
        last_login: new Date()
      });
    }

    invalidateDevicesListCache(req);

    res.json({
      success: true,
      message: `Device ${device_id} bound to ${targetUser.name} successfully`,
      data: device
    });
  } catch (error) {
    console.error('Error in bindDeviceToUser:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const deleteDevice = async (req, res) => {
  try {
    const sequelize = req.tenantSequelize || req.app.get('sequelize');
    const models = req.db || req.app.get('models');
    const { UserDevice } = models || {};

    const rawDeviceId = req.params.deviceId || req.body.device_id || req.query.device_id;
    if (!rawDeviceId) {
      return res.status(400).json({ success: false, message: 'device_id is required' });
    }

    const deviceId = String(rawDeviceId).trim();

    let deletedTelemetryCount = 0;
    let deletedPingsCount = 0;
    let deletedUserDevicesCount = 0;

    // Handle special case where deviceId is 'unknown' or empty/null
    let obtWhereClause = `device_id = :deviceId OR (payload->>'device_id') = :deviceId`;
    if (deviceId.toLowerCase() === 'unknown') {
      obtWhereClause = `device_id = 'unknown' OR (payload->>'device_id') = 'unknown' OR device_id IS NULL OR device_id = '' OR (payload->>'device_id') IS NULL OR (payload->>'device_id') = ''`;
    }

    // 1. Delete from offline_bg_tracking
    const [obtResult] = await sequelize.query(
      `DELETE FROM offline_bg_tracking WHERE ${obtWhereClause}`,
      { replacements: { deviceId } }
    );
    deletedTelemetryCount = obtResult?.rowCount ?? (typeof obtResult === 'number' ? obtResult : 0);

    // 2. Delete from location_pings if exists
    try {
      let lpWhere = `device_id = :deviceId`;
      if (deviceId.toLowerCase() === 'unknown') {
        lpWhere = `device_id = 'unknown' OR device_id IS NULL OR device_id = ''`;
      }
      const [lpResult] = await sequelize.query(
        `DELETE FROM location_pings WHERE ${lpWhere}`,
        { replacements: { deviceId } }
      );
      deletedPingsCount = lpResult?.rowCount ?? (typeof lpResult === 'number' ? lpResult : 0);
    } catch (e) {
      // location_pings may not have this device or table
    }

    // 3. Delete from user_devices if exists
    try {
      if (UserDevice) {
        deletedUserDevicesCount = await UserDevice.destroy({
          where: sequelize.or(
            { device_id: deviceId },
            { android_id: deviceId }
          )
        });
      }
    } catch (e) {
      console.warn('user_devices delete warning:', e.message);
    }

    // 4. Detach company_devices
    try {
      await sequelize.query(
        `UPDATE company_devices SET android_id = NULL WHERE android_id = :deviceId`,
        { replacements: { deviceId } }
      );
    } catch (e) {}

    invalidateDevicesListCache(req);

    res.json({
      success: true,
      message: `Device ID "${deviceId}" and its data have been permanently deleted`,
      data: {
        device_id: deviceId,
        deleted_telemetry: deletedTelemetryCount,
        deleted_pings: deletedPingsCount,
        deleted_user_devices: deletedUserDevicesCount
      }
    });
  } catch (error) {
    console.error('Error in deleteDevice:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const bulkDeleteDevices = async (req, res) => {
  try {
    const sequelize = req.tenantSequelize || req.app.get('sequelize');
    const models = req.db || req.app.get('models');
    const { UserDevice } = models || {};

    const rawIds = req.body.device_ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return res.status(400).json({ success: false, message: 'device_ids array is required' });
    }

    const deviceIds = rawIds.map(id => String(id).trim()).filter(Boolean);
    if (deviceIds.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid device IDs provided' });
    }

    const hasUnknown = deviceIds.some(id => id.toLowerCase() === 'unknown');

    let obtCondition = `device_id IN (:deviceIds) OR (payload->>'device_id') IN (:deviceIds)`;
    if (hasUnknown) {
      obtCondition += ` OR device_id IS NULL OR device_id = '' OR (payload->>'device_id') IS NULL OR (payload->>'device_id') = ''`;
    }

    await sequelize.query(
      `DELETE FROM offline_bg_tracking WHERE ${obtCondition}`,
      { replacements: { deviceIds } }
    );

    try {
      let lpCondition = `device_id IN (:deviceIds)`;
      if (hasUnknown) {
        lpCondition += ` OR device_id IS NULL OR device_id = ''`;
      }
      await sequelize.query(
        `DELETE FROM location_pings WHERE ${lpCondition}`,
        { replacements: { deviceIds } }
      );
    } catch (e) {}

    try {
      if (UserDevice) {
        await sequelize.query(
          `DELETE FROM user_devices WHERE device_id IN (:deviceIds) OR android_id IN (:deviceIds)`,
          { replacements: { deviceIds } }
        );
      }
    } catch (e) {}

    try {
      await sequelize.query(
        `UPDATE company_devices SET android_id = NULL WHERE android_id IN (:deviceIds)`,
        { replacements: { deviceIds } }
      );
    } catch (e) {}

    invalidateDevicesListCache(req);

    res.json({
      success: true,
      message: `Successfully deleted ${deviceIds.length} device IDs`,
      deleted_count: deviceIds.length
    });
  } catch (error) {
    console.error('Error in bulkDeleteDevices:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Cache for computed user daily distances (TTL: 2 minutes)
const userDailyDistanceCache = new Map();

const getUserDailyDistances = async (req, res) => {
  try {
    const { userId } = req.params;
    const { startDate, endDate } = req.query;
    const sequelize = req.app.get('sequelize');

    const cacheKey = `${userId}_${startDate || 'all'}_${endDate || 'all'}`;
    const cached = userDailyDistanceCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < 120000)) {
      return res.json({
        success: true,
        data: cached.data,
        fromCache: true
      });
    }

    // 0. Fetch active device IDs for user first (fast indexed UUID lookup)
    let devIds = [];
    try {
      const activeDevices = await sequelize.query(
        "SELECT device_id, android_id FROM user_devices WHERE user_id = :userId AND status = 'ACTIVE'",
        { replacements: { userId }, type: sequelize.QueryTypes.SELECT }
      );
      devIds = [...new Set(activeDevices.flatMap(d => [d.device_id, d.android_id]).filter(Boolean))];
    } catch (devErr) {
      console.warn('[getUserDailyDistances] activeDevices lookup note:', devErr.message);
    }

    const startBoundObj = startDate ? new Date(startDate) : null;
    const endBoundObj = endDate ? new Date(`${String(endDate).slice(0, 10)}T23:59:59.999Z`) : null;

    // 1. Fetch from location_pings (index-friendly UUID lookup)
    let pingQuery = `
      SELECT 
        lp.latitude,
        lp.longitude,
        lp.device_time_utc as timestamp,
        lp.accuracy_m as accuracy
      FROM location_pings lp
      WHERE (lp.user_id = :userId ${devIds.length > 0 ? 'OR lp.device_id IN (:devIds)' : ''})
        AND lp.latitude IS NOT NULL AND lp.longitude IS NOT NULL
        AND lp.latitude != 0 AND lp.longitude != 0
    `;
    const pingReplacements = { userId, ...(devIds.length > 0 ? { devIds } : {}) };
    if (startBoundObj) {
      pingQuery += ` AND lp.device_time_utc >= :startDate`;
      pingReplacements.startDate = startBoundObj;
    }
    if (endBoundObj) {
      pingQuery += ` AND lp.device_time_utc <= :endDate`;
      pingReplacements.endDate = endBoundObj;
    }

    // 2. Fetch from offline_bg_tracking (index-friendly UUID lookup)
    let obtQuery = `
      SELECT 
        (obt.payload->>'latitude')::numeric as latitude,
        (obt.payload->>'longitude')::numeric as longitude,
        COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) as timestamp,
        (obt.payload->>'accuracy')::numeric as accuracy
      FROM offline_bg_tracking obt
      WHERE (obt.user_id = :userId ${devIds.length > 0 ? 'OR obt.device_id IN (:devIds)' : ''})
        AND obt.payload->>'latitude' IS NOT NULL 
        AND obt.payload->>'longitude' IS NOT NULL
        AND (obt.payload->>'latitude')::numeric != 0
        AND (obt.payload->>'longitude')::numeric != 0
    `;
    const obtReplacements = { userId, ...(devIds.length > 0 ? { devIds } : {}) };
    if (startBoundObj) {
      obtQuery += ` AND obt.created_at_utc >= :obtStartBound AND COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) >= :startDate`;
      obtReplacements.startDate = startBoundObj;
      obtReplacements.obtStartBound = new Date(startBoundObj.getTime() - 24 * 60 * 60 * 1000);
    }
    if (endBoundObj) {
      obtQuery += ` AND obt.created_at_utc <= :obtEndBound AND COALESCE((obt.payload->>'timestamp_utc')::timestamp with time zone, obt.created_at_utc) <= :endDate`;
      obtReplacements.endDate = endBoundObj;
      obtReplacements.obtEndBound = new Date(endBoundObj.getTime() + 24 * 60 * 60 * 1000);
    }

    // 3. Fetch handshake points from tour_plan_days
    let handshakeQuery = `
      SELECT 
        handshake_user_lat as latitude,
        handshake_user_lng as longitude,
        handshake_time as timestamp,
        50 as accuracy
      FROM tour_plan_days
      WHERE handshake_verified_by_user_id = :userId
        AND handshake_user_lat IS NOT NULL 
        AND handshake_user_lng IS NOT NULL
    `;
    const handshakeReplacements = { userId };
    if (startBoundObj) {
      handshakeQuery += ` AND handshake_time >= :startDate`;
      handshakeReplacements.startDate = startBoundObj;
    }
    if (endBoundObj) {
      handshakeQuery += ` AND handshake_time <= :endDate`;
      handshakeReplacements.endDate = endBoundObj;
    }

    // 4. Fetch visit check-in points as fallback (date-bounded & UUID-indexed)
    let visitDateFilter = '';
    const visitReplacements = { userId };
    if (startBoundObj) {
      visitDateFilter += ` AND created_at >= :startDate`;
      visitReplacements.startDate = startBoundObj;
    }
    if (endBoundObj) {
      visitDateFilter += ` AND created_at <= :endDate`;
      visitReplacements.endDate = endBoundObj;
    }
    const visitQuery = `
      SELECT latitude, longitude, created_at as timestamp, 30 as accuracy
      FROM (
        SELECT latitude, longitude, created_at FROM doctor_visits WHERE user_id = :userId AND latitude IS NOT NULL ${visitDateFilter}
        UNION ALL
        SELECT latitude, longitude, created_at FROM chemist_visits WHERE user_id = :userId AND latitude IS NOT NULL ${visitDateFilter}
        UNION ALL
        SELECT latitude, longitude, created_at FROM stockist_visits WHERE user_id = :userId AND latitude IS NOT NULL ${visitDateFilter}
      ) visits
    `;

    // Execute all 4 independent distance source queries in parallel
    const [pingPoints, obtPoints, handshakePoints, visitPoints] = await Promise.all([
      sequelize.query(pingQuery, { replacements: pingReplacements, type: sequelize.QueryTypes.SELECT })
        .catch(e => { console.warn('[getUserDailyDistances] location_pings query note:', e.message); return []; }),
      sequelize.query(obtQuery, { replacements: obtReplacements, type: sequelize.QueryTypes.SELECT })
        .catch(e => { console.warn('[getUserDailyDistances] offline_bg_tracking query note:', e.message); return []; }),
      sequelize.query(handshakeQuery, { replacements: handshakeReplacements, type: sequelize.QueryTypes.SELECT })
        .catch(() => []),
      sequelize.query(visitQuery, { replacements: visitReplacements, type: sequelize.QueryTypes.SELECT })
        .catch(() => [])
    ]);

    // Group points by local calendar date (Asia/Kolkata)
    const pointsByDate = {};

    const addPoint = (pt, isVisit = false) => {
      if (!pt || !pt.latitude || !pt.longitude || !pt.timestamp) return;
      const lat = parseFloat(pt.latitude);
      const lng = parseFloat(pt.longitude);
      if (isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) return;

      const d = new Date(pt.timestamp);
      if (isNaN(d.getTime())) return;

      let dateStr;
      try {
        dateStr = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      } catch (err) {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        dateStr = `${y}-${m}-${day}`;
      }

      if (!pointsByDate[dateStr]) {
        pointsByDate[dateStr] = { raw: [], visits: [] };
      }

      if (isVisit) {
        pointsByDate[dateStr].visits.push({ lat, lng, timestamp: d });
      } else {
        pointsByDate[dateStr].raw.push({ lat, lng, timestamp: d });
      }
    };

    pingPoints.forEach(p => addPoint(p, false));
    obtPoints.forEach(p => addPoint(p, false));
    handshakePoints.forEach(p => addPoint(p, false));
    visitPoints.forEach(p => addPoint(p, true));

    // Calculate distance for each day
    const result = {};
    Object.keys(pointsByDate).forEach(dateStr => {
      const dayData = pointsByDate[dateStr];
      let pointsToUse = dayData.raw && dayData.raw.length > 0 ? dayData.raw : dayData.visits;

      pointsToUse.sort((a, b) => a.timestamp - b.timestamp);

      // Clean jitter
      const cleaned = filterGPSJitter(pointsToUse, 15);

      let distMeters = 0;
      for (let i = 0; i < cleaned.length - 1; i++) {
        const p1 = cleaned[i];
        const p2 = cleaned[i + 1];
        distMeters += getDistanceMeters(p1.lat, p1.lng, p2.lat, p2.lng);
      }

      const distKm = parseFloat((distMeters / 1000).toFixed(2));
      result[dateStr] = {
        distance_km: distKm,
        points_count: cleaned.length
      };
    });

    // Store in cache
    userDailyDistanceCache.set(cacheKey, {
      timestamp: Date.now(),
      data: result
    });

    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    console.error('Error in getUserDailyDistances:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to calculate user daily distances'
    });
  }
};

module.exports = {
  processTelemetryBatch,
  createOfflineBgTracking,
  getAllOfflineBgTracking,
  getOfflineBgTrackingById,
  getUsersWithLocation,
  getUserLocationHistory,
  getUserRouteData,
  getAllUsersRouteData,
  getUserDailyDistances,
  getUserDayTimeline,
  getDevicesList,
  bindDeviceToUser,
  deleteDevice,
  bulkDeleteDevices
};
