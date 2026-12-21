#!/usr/bin/env node
// dsh-brief — compress a DSH session into a handoff brief for a planning model.
//   dsh-brief <sessionId> [--out FILE] [--events N] [--max-chars M] [--with-errors]
//                        [--keep-user N] [--keep-assist N]
import process from 'node:process';
import fs from 'node:fs';
import { createRpc } from '../lib/rpc.js';
import { buildBrief } from '../lib/bridge.js';

const [, , sid, ...rest] = process.argv;
if (!sid) {
  console.error('usage: dsh-brief <sessionId> [--out FILE] [--events N]');
  process.exit(2);
}
const argOf = (name, fallback) => {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : fallback;
};

try {
  const rpc = createRpc({ env: process.env }).rpc;
  const text = await buildBrief({
    rpc,
    sessionId: sid,
    options: {
      events: argOf('--events', '4000'),
      maxChars: argOf('--max-chars', '700'),
      withErrors: rest.includes('--with-errors'),
      keepUser: argOf('--keep-user', '16'),
      keepAssist: argOf('--keep-assist', '16'),
    },
  });
  const out = argOf('--out', '');
  if (out) {
    fs.writeFileSync(out, text);
    console.error(`written: ${out} (${text.length} chars)`);
  } else {
    process.stdout.write(text);
  }
} catch (error) {
  console.error(`dsh-brief: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
