#!/usr/bin/env node
'use strict';

/**
 * post-x-lifetime50-2026-11-08.js
 * Posts a single tweet promoting the Lifetime $50 flash sale.
 * Uses env-var OAuth 1.0a credentials (no DB lookup needed).
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const crypto = require('crypto');
const https  = require('https');

const TWEET_TEXT =
  "Santino's full library — forever — just $50 💎\n\nEvery video. Every event. Every drop. Yours for life.\n\nLifetime PRIME → pnptv.app/lifetime50 🔥";

const DRY_RUN = process.argv.includes('--dry-run');

function pctEncode(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function buildOAuth1Header(method, url, bodyParams, creds) {
  const { consumerKey, consumerSecret, accessToken, tokenSecret } = creds;
  const oauthParams = {
    oauth_consumer_key:     consumerKey,
    oauth_nonce:            crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp:        String(Math.floor(Date.now() / 1000)),
    oauth_token:            accessToken,
    oauth_version:          '1.0',
  };

  const allParams   = Object.assign({}, bodyParams, oauthParams);
  const encoded     = Object.entries(allParams)
    .map(([k, v]) => [pctEncode(k), pctEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
  const paramString = encoded.map(([k, v]) => `${k}=${v}`).join('&');
  const baseString  = `${method}&${pctEncode(url)}&${pctEncode(paramString)}`;
  const signingKey  = `${pctEncode(consumerSecret)}&${pctEncode(tokenSecret)}`;
  const signature   = crypto.createHmac('sha1', signingKey).update(baseString).digest('base64');

  oauthParams.oauth_signature = signature;
  const headerParts = Object.entries(oauthParams)
    .map(([k, v]) => `${pctEncode(k)}="${pctEncode(v)}"`)
    .join(', ');
  return `OAuth realm="", ${headerParts}`;
}

async function postTweet(text) {
  const url  = 'https://api.twitter.com/2/tweets';
  const body = JSON.stringify({ text });
  const creds = {
    consumerKey:    process.env.TWITTER_CONSUMER_KEY,
    consumerSecret: process.env.TWITTER_CONSUMER_SECRET,
    accessToken:    process.env.TWITTER_ACCESS_TOKEN,
    tokenSecret:    process.env.TWITTER_ACCESS_TOKEN_SECRET,
  };
  if (!creds.consumerKey || !creds.accessToken) throw new Error('Twitter credentials not set in env');

  const auth = buildOAuth1Header('POST', url, {}, creds);

  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method:  'POST',
      headers: {
        'Authorization': auth,
        'Content-Type':  'application/json',
        'User-Agent':    'PNPtv/1.0',
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(JSON.parse(data));
        } else {
          reject(new Error(`Twitter ${res.statusCode}: ${data}`));
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function main() {
  console.log('\n── X/Twitter post ──');
  console.log('Text:\n' + TWEET_TEXT);
  console.log(`\nChar count: ${TWEET_TEXT.length}`);

  if (DRY_RUN) {
    console.log('\nDRY RUN — tweet not sent. Remove --dry-run to post.\n');
    process.exit(0);
  }

  const result = await postTweet(TWEET_TEXT);
  console.log('\nPosted! Tweet ID:', result?.data?.id);
  console.log(`https://twitter.com/i/web/status/${result?.data?.id}\n`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err.message); process.exit(1); });
