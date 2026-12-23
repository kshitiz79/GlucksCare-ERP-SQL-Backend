// Sql-Backend/src/services/whatsappService.js
// Service to manage WhatsApp triggers via RBSH WhatsApp API
const fs = require('fs');
const path = require('path');

let cachedToken = null;

const getSettings = () => {
  const candidates = [
    path.join(__dirname, '../../../whatsapp_settings.json'),
    path.join(__dirname, '../../whatsapp_settings.json')
  ];
  const DEFAULT_SETTINGS = {
    userCreation: {
      campaignName: 'welcome_message_sr',
      templateId: '2c807ad8-584c-477e-905a-46cece539244'
    },
    salesTarget: {
      campaignName: 'sales_target_assignment',
      templateId: ''
    }
  };

  try {
    for (const filePath of candidates) {
      if (fs.existsSync(filePath)) {
        const data = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(data);
        return {
          ...DEFAULT_SETTINGS,
          ...parsed,
          salesTarget: parsed?.salesTarget || DEFAULT_SETTINGS.salesTarget
        };
      }
    }
  } catch (err) {
    console.error('[WhatsApp Service] Error reading settings file:', err);
  }
  return DEFAULT_SETTINGS;
};
let tokenExpiry = 0;

const ensureToken = async () => {
  if (cachedToken && Date.now() < tokenExpiry - 60000) {
    return cachedToken;
  }

  const url = process.env.WHATSAPP_API_URL || 'https://app.aoneix.com';
  const apiKey = process.env.WHATSAPP_API_KEY;
  const email = process.env.WHATSAPP_EMAIL || 'gluckscarepharmaceuticals@gmail.com';
  const password = process.env.WHATSAPP_PASSWORD || '*Gluckscare9217331252';

  if (!apiKey) {
    throw new Error('WHATSAPP_API_KEY is not configured in backend env');
  }

  const res = await fetch(`${url}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey
    },
    body: JSON.stringify({ email, password })
  });

  const json = await res.json();
  const token = json?.data?.token || json?.token;
  if (!token) {
    throw new Error(json?.message || 'RBSH WhatsApp login failed');
  }

  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
    tokenExpiry = payload.exp * 1000;
  } catch (err) {
    tokenExpiry = Date.now() + 23 * 3600 * 1000; // fallback 23 hours
  }

  cachedToken = token;
  return cachedToken;
};

/**
 * Sends a welcome campaign message to the user's mobile number.
 * @param {string} mobileNumber 
 */
const sendWelcomeMessage = async (mobileNumber) => {
  if (!mobileNumber) {
    console.log('[WhatsApp Welcome] No mobile number provided, skipping.');
    return;
  }

  // Clean phone number: remove non-digits
  let phone = mobileNumber.replace(/\D/g, '');
  if (phone.length === 10) {
    phone = '91' + phone; // Add default India country code
  }

  if (!phone) {
    console.log('[WhatsApp Welcome] Invalid mobile number formatting, skipping.');
    return;
  }

  try {
    const token = await ensureToken();
    const url = process.env.WHATSAPP_API_URL || 'https://app.aoneix.com';

    const settings = getSettings();
    const campaignName = settings?.userCreation?.campaignName || 'welcome_message_sr';
    const templateId = settings?.userCreation?.templateId || '2c807ad8-584c-477e-905a-46cece539244';

    console.log(`[WhatsApp Welcome] Triggering welcome campaign for number: ${phone} (Template: ${campaignName})`);
    const res = await fetch(`${url}/api/campaigns/phone-numbers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        campaignName,
        templateId,
        numbers: [phone]
      })
    });

    const status = res.status;
    const bodyText = await res.text();
    console.log(`[WhatsApp Welcome] Response status: ${status}, body: ${bodyText}`);
  } catch (err) {
    console.error('[WhatsApp Welcome] Error sending welcome message:', err.message);
  }
};

const normalizePhone = (mobileNumber, defaultCountryCode = '91') => {
  if (!mobileNumber) return '';
  let phone = String(mobileNumber).replace(/\D/g, '');
  if (!phone) return '';
  if (phone.length === 10) {
    phone = `${defaultCountryCode}${phone}`;
  } else if (phone.length === 11 && phone.startsWith('0')) {
    phone = `${defaultCountryCode}${phone.slice(1)}`;
  }
  return phone;
};

/**
 * Sanitize a template body variable so Meta / RBSH never rejects newlines, tabs, or excessive spaces.
 */
const sanitizeTemplateParam = (val, maxLen = 1000) => {
  const str = String(val ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {4,}/g, '   ')
    .trim();
  if (!str) return '-';
  return str.length > maxLen ? `${str.slice(0, maxLen - 3)}...` : str;
};

const getTemplatePlaceholderCount = (bodyText = '') => {
  if (!bodyText || typeof bodyText !== 'string') return null;
  const regex = /\{\{([a-zA-Z0-9_]+)\}\}/g;
  const seen = [];
  let m;
  while ((m = regex.exec(bodyText)) !== null) {
    if (!seen.includes(m[1])) seen.push(m[1]);
  }
  return seen.length;
};

const fitVariablesToTemplateCount = (vars, expectedCount) => {
  if (expectedCount === null || expectedCount === undefined) return vars;
  if (expectedCount <= 0) return [];
  if (vars.length === expectedCount) return vars;
  if (expectedCount === 1) {
    return [sanitizeTemplateParam(vars.filter(Boolean).join(' | '))];
  }
  if (vars.length > expectedCount) {
    // Keep prefix intact and merge remaining items into the last expected slot
    const head = vars.slice(0, expectedCount - 1);
    const tail = sanitizeTemplateParam(vars.slice(expectedCount - 1).filter(Boolean).join(' | '));
    return [...head, tail];
  }
  const padded = [...vars];
  while (padded.length < expectedCount) {
    padded.push('-');
  }
  return padded;
};

/**
 * Sends a parameterized template message via RBSH WhatsApp Tool API (with campaign & Meta fallback).
 */
const sendTemplateNotification = async ({
  mobileNumber,
  customerName = 'Team Member',
  campaignName,
  templateId,
  bodyVariables = [],
  language = 'en_US'
}) => {
  const phone = normalizePhone(mobileNumber);
  if (!phone) {
    throw new Error('Recipient mobile number is missing or invalid');
  }

  const cleanCampaignName = (campaignName || '').trim();
  const cleanTemplateId = (templateId || '').trim();
  if (!cleanTemplateId && !cleanCampaignName) {
    throw new Error('WhatsApp template is not configured. Please upload the Sales Target template in your WhatsApp tool and configure it under WhatsApp -> Settings.');
  }

  let sanitizedVars = bodyVariables.map((v) => sanitizeTemplateParam(v));
  const url = process.env.WHATSAPP_API_URL || 'https://app.aoneix.com';

  let headers = null;
  let rbshErrorMsg = null;

  try {
    const token = await ensureToken();
    headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    };
  } catch (authErr) {
    rbshErrorMsg = authErr.message;
    console.warn('[WhatsApp Template] RBSH auth failed, trying Meta fallback if available:', authErr.message);
  }

  let customerId = null;
  let resolvedTplId = cleanTemplateId;
  let resolvedCampaignName = cleanCampaignName;
  let resolvedLanguage = language;

  if (headers) {
    // 1. Resolve customerId on RBSH SaaS
    try {
      const custRes = await fetch(`${url}/customers/find-or-create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mobileNumber: phone, firstName: customerName || 'Team Member' })
      });
      const custJson = await custRes.json().catch(() => ({}));
      const custData = custJson?.data || custJson;
      customerId = custData?.customerId || custData?.id || custJson?.customerId || custJson?.id || null;
    } catch (err) {
      console.warn('[WhatsApp Template] find-or-create customer failed:', err.message);
    }

    // 2. Resolve templateId, exact template name/language & expected placeholder count from RBSH templates
    try {
      const tplRes = await fetch(`${url}/templates`, { headers });
      const tplJson = await tplRes.json().catch(() => ({}));
      const tplList = Array.isArray(tplJson)
        ? tplJson
        : (Array.isArray(tplJson?.content) ? tplJson.content : (Array.isArray(tplJson?.data?.content) ? tplJson.data.content : (Array.isArray(tplJson?.data) ? tplJson.data : [])));

      const match =
        (resolvedTplId && tplList.find(t => t.id === resolvedTplId)) ||
        (cleanCampaignName && tplList.find(t => t.name === cleanCampaignName)) ||
        tplList.find(t => /sales.?target/i.test(t.name || '') && String(t.status || '').toUpperCase() === 'APPROVED') ||
        tplList.find(t => t.bodyText && /sales target/i.test(t.bodyText) && /\{\{6\}\}/.test(t.bodyText));

      if (match) {
        if (!resolvedTplId) resolvedTplId = match.id;
        if (match.name) resolvedCampaignName = match.name;
        if (match.language) resolvedLanguage = match.language;
        const expectedCount = getTemplatePlaceholderCount(match.bodyText);
        if (expectedCount !== null) {
          sanitizedVars = fitVariablesToTemplateCount(sanitizedVars, expectedCount);
        }
      }
    } catch (err) {
      console.warn('[WhatsApp Template] lookup templates failed:', err.message);
    }

    // 3. Try RBSH SaaS /templates/send (preferred when conversationId & templateId exist)
    if (resolvedTplId && customerId) {
      try {
        const convRes = await fetch(`${url}/conversations/${customerId}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({})
        });
        const convJson = await convRes.json().catch(() => ({}));
        const convData = convJson?.data || convJson;
        const conversationId = convData?.id || convData?.conversationId || convJson?.id || convJson?.conversationId;

        if (conversationId) {
          const sendRes = await fetch(`${url}/templates/send`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              templateId: resolvedTplId,
              conversationId,
              ...(sanitizedVars.length > 0 ? { bodyVariables: sanitizedVars } : {})
            })
          });
          const sendJson = await sendRes.json().catch(() => ({}));
          if (sendRes.ok && sendJson?.success !== false) {
            return { success: true, provider: 'rbsh_template', phone, customerId, conversationId, response: sendJson };
          }
          rbshErrorMsg = sendJson?.message || rbshErrorMsg;
          console.warn('[WhatsApp Template] /templates/send returned non-ok, falling back to /api/campaigns:', sendJson);
        }
      } catch (err) {
        rbshErrorMsg = err.message;
        console.warn('[WhatsApp Template] /templates/send error, falling back:', err.message);
      }
    }

    // 4. Fallback: RBSH SaaS /api/campaigns with variables
    if (resolvedTplId && customerId) {
      try {
        const formattedVars = {};
        sanitizedVars.forEach((val, idx) => {
          formattedVars[String(idx + 1)] = { type: 'STATIC', value: val };
        });

        const campRes = await fetch(`${url}/api/campaigns`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            campaignName: resolvedCampaignName || 'sales_target_assignment',
            templateId: resolvedTplId,
            customerIds: [customerId],
            variables: formattedVars
          })
        });
        const campText = await campRes.text();
        if (campRes.ok) {
          let campJson = {};
          try { campJson = JSON.parse(campText); } catch {}
          if (campJson?.success !== false) {
            return { success: true, provider: 'rbsh_campaign', phone, customerId, response: campJson || campText };
          }
        }
        rbshErrorMsg = campText || rbshErrorMsg;
        console.warn('[WhatsApp Template] /api/campaigns failed:', campRes.status, campText);
      } catch (err) {
        rbshErrorMsg = err.message;
      }
    }
  }

  // 5. Final fallback: Direct Meta Graph API if WHATSAPP_PHONE_NUMBER_ID & WHATSAPP_ACCESS_TOKEN are present
  const metaPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const metaToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (metaPhoneId && metaToken && resolvedCampaignName) {
    const metaBody = {
      messaging_product: 'whatsapp',
      to: phone,
      type: 'template',
      template: {
        name: resolvedCampaignName,
        language: { code: resolvedLanguage || 'en_US' },
        ...(sanitizedVars.length > 0
          ? { components: [{ type: 'body', parameters: sanitizedVars.map((text) => ({ type: 'text', text })) }] }
          : {})
      }
    };
    const metaRes = await fetch(`https://graph.facebook.com/v19.0/${metaPhoneId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${metaToken}` },
      body: JSON.stringify(metaBody)
    });
    const metaJson = await metaRes.json().catch(() => ({}));
    if (metaRes.ok && !metaJson.error) {
      return { success: true, provider: 'meta_cloud_api', phone, response: metaJson };
    }
    throw new Error(metaJson?.error?.message || rbshErrorMsg || 'WhatsApp dispatch failed via RBSH and Meta API');
  }

  throw new Error(rbshErrorMsg || 'Failed to send WhatsApp template. Verify template name/ID in WhatsApp -> Settings and tool connection.');
};

module.exports = {
  sendWelcomeMessage,
  sendTemplateNotification,
  getSettings
};
