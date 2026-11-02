'use strict';
const { PrivyClient } = require('@privy-io/server-auth');
const { encodeFunctionData, formatUnits } = require('viem');
const https = require('https');

const WALLET_ID = process.env.PRIVY_SPLIT_CARLOS_WALLET_ID;
const FROM      = process.env.PRIVY_SPLIT_CARLOS_ADDRESS;
const TO        = process.env.CRYPTO_RECEIVING_ADDRESS;
const USDC      = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const CAIP2     = 'eip155:8453';
const ABI = [{ name:'transfer', type:'function', stateMutability:'nonpayable',
  inputs:[{name:'to',type:'address'},{name:'value',type:'uint256'}], outputs:[{type:'bool'}] }];

function rpc(body) {
  const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';
  return new Promise((res, rej) => {
    const d = JSON.stringify(body);
    const req = https.request(RPC, { method:'POST', headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(d)} }, (r) => {
      let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch(e) { rej(e); } });
    });
    req.on('error', rej); req.write(d); req.end();
  });
}

async function usdcBalance(addr) {
  const r = await rpc({ jsonrpc:'2.0', id:1, method:'eth_call',
    params:[{ to:USDC, data:'0x70a08231'+addr.replace(/^0x/,'').toLowerCase().padStart(64,'0') }, 'latest'] });
  return BigInt(r.result);
}

async function tryApp(label, appId, appSecret) {
  console.log(`\nTrying ${label} (${appId})...`);
  try {
    const privy = new PrivyClient(appId, appSecret);
    const bal = await usdcBalance(FROM);
    if (bal === 0n) { console.log('Balance is 0 — nothing to sweep.'); return true; }
    console.log(`Balance: ${formatUnits(bal, 6)} USDC`);
    console.log(`Sweeping → ${TO}`);
    const calldata = encodeFunctionData({ abi:ABI, functionName:'transfer', args:[TO, bal] });
    const result = await privy.walletApi.ethereum.sendTransaction({
      walletId: WALLET_ID, caip2: CAIP2,
      transaction: { from: FROM, to: USDC, data: calldata },
    });
    console.log('✓ Tx hash:', result.hash);
    console.log('BaseScan: https://basescan.org/tx/' + result.hash);
    return true;
  } catch(e) {
    console.log(`  ✗ ${e.message}`);
    return false;
  }
}

async function main() {
  console.log('WALLET_ID:', WALLET_ID);
  console.log('FROM     :', FROM);
  console.log('TO       :', TO);

  // Try treasury app first, then checkout app
  const apps = [
    ['TREASURY', process.env.PRIVY_TREASURY_APP_ID,                                         process.env.PRIVY_TREASURY_APP_SECRET],
    ['CHECKOUT', process.env.PRIVY_CHECKOUT_APP_ID || process.env.VITE_PRIVY_CHECKOUT_APP_ID, process.env.PRIVY_CHECKOUT_APP_SECRET],
    ['AUTH',     process.env.PRIVY_APP_ID,                                                   process.env.PRIVY_APP_SECRET],
  ];

  for (const [label, appId, appSecret] of apps) {
    if (!appId || !appSecret) { console.log(`\nSkipping ${label} — env vars missing`); continue; }
    const ok = await tryApp(label, appId, appSecret);
    if (ok) return;
  }

  console.error('\nAll apps failed — manual intervention needed.');
  process.exit(1);
}

main().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
