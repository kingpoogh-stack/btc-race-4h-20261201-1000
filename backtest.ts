import fs from 'node:fs';
import zlib from 'node:zlib';
import readline from 'node:readline';

async function loadBars() {
  const kitDir = '/home/hatch/workspace/makefun-kits/btc-race-4h-20261201-1000/btc-race-4h-20261201-1000-kit';
  const fileStream = fs.createReadStream(kitDir + '/dataset/bars/CBBTC.ndjson.gz');
  const rl = readline.createInterface({
    input: fileStream.pipe(zlib.createGunzip()),
    crlfDelay: Infinity
  });
  const bars = [];
  for await (const line of rl) {
    bars.push(JSON.parse(line));
  }
  return bars;
}

interface Params {
  fastSpan: number;
  slowSpan: number;
  mainTpBps: number;
  mainSlBps: number;
  probeTpBps: number;
  probeSlBps: number;
  probeMaxHold: number;
  useProbe: boolean;
}

function runSim(bars: any[], p: Params) {
  let cash = 1000_000_000n; // 1000 USDC in micro-USDC (6 decimals)
  let position: {
    type: 'main' | 'probe';
    qty: bigint;
    entryPrice: bigint; // micro-USDC per BTC
    cost: bigint; // micro-USDC
    barsHeld: number;
  } | null = null;

  let fastVal: number | null = null;
  let slowVal: number | null = null;
  const fastWarm: number[] = [];
  const slowWarm: number[] = [];

  let tradesCount = 0;
  let wins = 0;
  let totalFees = 0n;
  let peakEquity = cash;
  let maxDD = 0;

  // We simulate bar by bar.
  // Orders decided on bar t fill at open of bar t+1.
  // In the dataset, each bar has o, h, l, c, o_depth, c_depth, v.
  
  let pendingOrder: {
    side: 'buy' | 'sell';
    type?: 'main' | 'probe';
    notional?: bigint;
    qty?: bigint;
  } | null = null;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const closeNum = Number(bar.c);
    const openNum = Number(bar.o);

    // Update EMAs on close
    if (fastVal !== null) {
      fastVal += (2 / (p.fastSpan + 1)) * (closeNum - fastVal);
    } else {
      fastWarm.push(closeNum);
      if (fastWarm.length === p.fastSpan) {
        fastVal = fastWarm.reduce((a, b) => a + b, 0) / p.fastSpan;
      }
    }

    if (slowVal !== null) {
      slowVal += (2 / (p.slowSpan + 1)) * (closeNum - slowVal);
    } else {
      slowWarm.push(closeNum);
      if (slowWarm.length === p.slowSpan) {
        slowVal = slowWarm.reduce((a, b) => a + b, 0) / p.slowSpan;
      }
    }

    const prevGap = fastVal !== null && slowVal !== null ? (fastVal - slowVal) : null; // wait, need previous bar gap for cross
  }

  // Let's implement a clean simulation loop tracking previous fast/slow values.
  return { pnl: 0, trades: 0, winRate: 0, maxDD: 0 };
}

async function main() {
  const bars = await loadBars();
  console.log(`Loaded ${bars.length} bars.`);
}

main().catch(console.error);
