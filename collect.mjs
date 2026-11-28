#!/usr/bin/env node
// Collects public on-chain payments to each service's receiving addresses and
// writes data/payments.json (append-only, deduplicated by tx), data/state.json
// (where each chain scan stopped) and data/summary.json (what the pages show).
//
// No API keys. Node 20+, no dependencies. Usage: node collect.mjs
// Adding a service = one entry in services.json, no code change.
import { readFile, writeFile } from "node:fs/promises";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const DAY = 86_400_000;
const WEEKS_SHOWN = 12;
const REFRESH_HOURS = 6;

// Chain settings shared by all services. Block numbers only, never block-time
// estimates: Base's block rate has changed over time.
const CHAINS = {
	base: {
		kind: "evm",
		label: "Base",
		protocols: "x402 or MPP",
		rpc: process.env.BASE_RPC || "https://base-rpc.publicnode.com",
		tokens: { "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "USDC" },
		maxRange: 50_000, // publicnode caps eth_getLogs at 50,000 blocks
		confirmations: 10,
		defaultStartBlock: 55_800_000,
		address: "https://basescan.org/address/",
		tx: "https://basescan.org/tx/",
	},
	tempo: {
		kind: "evm",
		label: "Tempo",
		protocols: "MPP",
		rpc: process.env.TEMPO_RPC || "https://rpc.tempo.xyz",
		tokens: {
			"0x20c000000000000000000000b9537d11c60e8b50": "USDC.e",
			"0x20c0000000000000000000006a37da5c996874be": "OpenUSD",
		},
		maxRange: 99_000, // rpc.tempo.xyz allows 100,000
		confirmations: 0, // Tempo has deterministic finality
		defaultStartBlock: 51_140_000,
		address: "https://explore.tempo.xyz/address/",
		tx: "https://explore.tempo.xyz/tx/",
	},
	solana: {
		kind: "solana",
		label: "Solana",
		protocols: "x402",
		rpc: process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com",
		mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
		address: "https://solscan.io/account/",
		tx: "https://solscan.io/tx/",
	},
};
const DECIMALS = 6; // USDC, USDC.e and OpenUSD

const readJson = async (path, fallback) => {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (e) {
		if (e.code === "ENOENT" && fallback !== undefined) return fallback;
		throw e;
	}
};
const writeJson = (path, value, indent = 1) => writeFile(path, JSON.stringify(value, null, indent) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => "0x" + n.toString(16);
const isEvm = (chain) => CHAINS[chain]?.kind === "evm";
const txKey = (chain, tx) => `${chain}:${isEvm(chain) ? tx.toLowerCase() : tx}`;

// JSON-RPC with retries for rate limits and flaky public endpoints.
async function rpc(url, method, params) {
	let lastError;
	for (let attempt = 0; attempt < 5; attempt++) {
		if (attempt) await sleep(1000 * 2 ** attempt);
		try {
			const res = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
				signal: AbortSignal.timeout(30_000),
			});
			if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
			const body = await res.json();
			if (body.error) {
				const msg = `${method}: ${body.error.message ?? JSON.stringify(body.error)}`;
				// Rate limits come back as JSON-RPC errors on some providers.
				if (/rate|limit|too many|timeout/i.test(msg)) throw new Error(msg);
				throw Object.assign(new Error(msg), { fatal: true });
			}
			return body.result;
		} catch (e) {
			if (e.fatal) throw e;
			lastError = e;
		}
	}
	throw lastError;
}

// --- EVM chains (Base, Tempo): Transfer logs with topic2 = payTo ---
async function collectEvm(chainId, svc, cursor, found) {
	const chain = CHAINS[chainId];
	const payTo = svc.payTo?.[chainId];
	if (!payTo) return;
	const head = Number(await rpc(chain.rpc, "eth_blockNumber", [])) - chain.confirmations;
	const start = svc.startBlocks?.[chainId] ?? chain.defaultStartBlock;
	let from = cursor.lastBlock != null ? cursor.lastBlock + 1 : start;
	const toTopic = "0x" + payTo.toLowerCase().replace(/^0x/, "").padStart(64, "0");
	const blockTimes = new Map();
	let chunks = 0;
	while (from <= head) {
		const to = Math.min(from + chain.maxRange - 1, head);
		const logs = await rpc(chain.rpc, "eth_getLogs", [
			{ fromBlock: hex(from), toBlock: hex(to), address: Object.keys(chain.tokens), topics: [TRANSFER, null, toTopic] },
		]);
		const rows = [];
		for (const log of logs) {
			if (log.removed || log.topics.length !== 3) continue;
			const block = Number(log.blockNumber);
			let ts = log.blockTimestamp ? Number(log.blockTimestamp) : blockTimes.get(block);
			if (ts == null) {
				const b = await rpc(chain.rpc, "eth_getBlockByNumber", [log.blockNumber, false]);
				ts = Number(b.timestamp);
			}
			blockTimes.set(block, ts);
			rows.push({
				service: svc.id,
				chain: chainId,
				time: new Date(ts * 1000).toISOString().replace(".000Z", "Z"),
				amount: Number(BigInt(log.data)) / 10 ** DECIMALS,
				token: chain.tokens[log.address.toLowerCase()] ?? log.address,
				payer: "0x" + log.topics[1].slice(-40).toLowerCase(), // buyer; tx.from is the facilitator
				tx: log.transactionHash.toLowerCase(),
				block,
			});
		}
		// Rows and cursor advance together, so a failure in a later chunk keeps this one.
		found.push(...rows);
		cursor.lastBlock = to;
		from = to + 1;
		chunks++;
	}
	console.log(`  ${chainId}: scanned ${chunks} chunk(s) up to block ${cursor.lastBlock ?? "-"}`);
}

// --- Solana: signatures on the USDC token account, then the balance change ---
async function collectSolana(svc, cursor, found) {
	const chain = CHAINS.solana;
	const account = svc.payTo?.solanaTokenAccount;
	if (!account) return;
	const sigs = [];
	let before;
	for (;;) {
		const page = await rpc(chain.rpc, "getSignaturesForAddress", [
			account,
			{ limit: 1000, before, until: cursor.lastSignature ?? undefined, commitment: "finalized" },
		]);
		sigs.push(...page);
		if (page.length < 1000) break;
		before = page.at(-1).signature;
	}
	sigs.reverse(); // oldest first, so the cursor only moves forward
	for (const s of sigs) {
		if (!s.err) {
			await sleep(250); // the public RPC rate-limits bursts
			const tx = await rpc(chain.rpc, "getTransaction", [
				s.signature,
				{ encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "finalized" },
			]);
			const row = tx && solanaPayment(tx, account, svc);
			if (row) found.push({ ...row, service: svc.id, chain: "solana", tx: s.signature });
		}
		cursor.lastSignature = s.signature;
	}
	console.log(`  solana: ${sigs.length} new signature(s)`);
}

function solanaPayment(tx, account, svc) {
	if (tx.meta?.err) return null;
	const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
	const usdc = (list) => (list ?? []).filter((b) => b.mint === CHAINS.solana.mint);
	const pre = usdc(tx.meta.preTokenBalances);
	const post = usdc(tx.meta.postTokenBalances);
	const amountOf = (list, acct) => BigInt(list.find((b) => keys[b.accountIndex] === acct)?.uiTokenAmount.amount ?? 0);
	const delta = amountOf(post, account) - amountOf(pre, account);
	if (delta <= 0n) return null; // outgoing or no USDC movement
	// Payer: the owner whose USDC balance fell the most (the facilitator only pays fees).
	let payer = null;
	let biggestDrop = 0n;
	for (const b of pre) {
		const acct = keys[b.accountIndex];
		if (acct === account) continue;
		const drop = BigInt(b.uiTokenAmount.amount) - amountOf(post, acct);
		if (drop > biggestDrop) [payer, biggestDrop] = [b.owner, drop];
	}
	return {
		time: new Date(tx.blockTime * 1000).toISOString().replace(".000Z", "Z"),
		amount: Number(delta) / 10 ** DECIMALS,
		token: "USDC",
		payer: payer ?? "unknown",
		block: tx.slot,
	};
}

// --- health of each service (status line on the service page) ---
async function health(svc) {
	if (!svc.links?.health) return null;
	const checkedAt = new Date().toISOString();
	try {
		const res = await fetch(svc.links.health, { signal: AbortSignal.timeout(10_000) });
		const body = await res.json().catch(() => null);
		// Newest "as_of_date" anywhere in the body, if the service reports one.
		const dates = [];
		const walk = (v) => {
			if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) k === "as_of_date" && typeof x === "string" ? dates.push(x) : walk(x);
		};
		walk(body);
		return { up: res.ok && body?.ok !== false, dataAsOf: dates.sort().at(-1) ?? null, checkedAt };
	} catch {
		return { up: false, dataAsOf: null, checkedAt };
	}
}

// --- summary ---
const round2 = (n) => Math.round(n * 1e6) / 1e6;
const weekStart = (ms) => {
	const d = new Date(ms);
	const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
	return day - ((d.getUTCDay() + 6) % 7) * DAY; // Monday 00:00 UTC
};
const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function pattern(times) {
	const n = times.length;
	if (n === 1) return "Once";
	if (n === 2) return "Twice";
	const gaps = times.slice(1).map((t, i) => (t - times[i]) / DAY).sort((a, b) => a - b);
	const median = gaps[Math.floor(gaps.length / 2)];
	if (median >= 6 && median <= 8) {
		const byDay = new Map();
		for (const t of times) {
			const d = new Date(t).getUTCDay();
			byDay.set(d, [...(byDay.get(d) ?? []), t]);
		}
		const [day, onDay] = [...byDay].sort((a, b) => b[1].length - a[1].length)[0];
		if (onDay.length / n < 0.6) return "About weekly";
		const mins = onDay.map((t) => new Date(t).getUTCHours() * 60 + new Date(t).getUTCMinutes()).sort((a, b) => a - b);
		const m = Math.round(mins[Math.floor(mins.length / 2)] / 5) * 5;
		const hhmm = `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
		return `Weekly, ${WEEKDAYS[day]} ~${hhmm} UTC`;
	}
	if (median < 0.7) return "Several a day";
	if (median <= 1.4) return "About daily";
	const [lo, hi] = [gaps[0], gaps.at(-1)];
	const span = (a, b, unit) => (a === b ? `Every ${a} ${unit}` : `Every ${a}–${b} ${unit}`);
	if (hi < 7) return span(Math.max(1, Math.round(lo)), Math.round(hi), "days");
	return span(Math.max(1, Math.round(lo / 7)), Math.max(1, Math.round(hi / 7)), "weeks");
}

function totalsOf(rows) {
	const paid = rows.filter((r) => !r.test);
	const byPayer = new Map();
	for (const r of paid) byPayer.set(r.payer, (byPayer.get(r.payer) ?? 0) + 1);
	const last = paid.at(-1);
	return {
		revenue: round2(paid.reduce((s, r) => s + r.amount, 0)),
		calls: paid.length,
		calls7d: paid.filter((r) => Date.parse(r.time) > Date.now() - 7 * DAY).length,
		payers: byPayer.size,
		repeatPayers: [...byPayer.values()].filter((c) => c > 1).length,
		lastPayment: last ? { time: last.time, chain: last.chain, service: last.service } : null,
		testCalls: rows.length - paid.length,
		testRevenue: round2(rows.filter((r) => r.test).reduce((s, r) => s + r.amount, 0)),
	};
}

function summarize(config, payments, state, healthById) {
	const now = Date.now();
	const thisWeek = weekStart(now);
	const weekStarts = Array.from({ length: WEEKS_SHOWN }, (_, i) => thisWeek - (WEEKS_SHOWN - 1 - i) * 7 * DAY);
	const chainIds = Object.keys(CHAINS);
	const paid = payments.filter((p) => !p.test);

	const weeks = weekStarts.map((ws) => {
		const inWeek = paid.filter((p) => weekStart(Date.parse(p.time)) === ws);
		const bucket = (key) => {
			const out = {};
			for (const p of inWeek) {
				const o = (out[p[key]] ??= { revenue: 0, calls: 0 });
				o.revenue = round2(o.revenue + p.amount);
				o.calls++;
			}
			return out;
		};
		return { start: isoDate(ws), byService: bucket("service"), byChain: bucket("chain") };
	});

	const byChain = (rows) =>
		Object.fromEntries(
			chainIds.map((c) => {
				const r = rows.filter((p) => p.chain === c);
				return [c, { revenue: round2(r.reduce((s, p) => s + p.amount, 0)), calls: r.length }];
			}),
		);

	const services = config.services.map((svc) => {
		const rows = payments.filter((p) => p.service === svc.id);
		const ext = rows.filter((p) => !p.test);
		const payerMap = new Map();
		for (const p of rows) {
			const k = `${p.chain}:${p.payer}`;
			const e = payerMap.get(k) ?? { address: p.payer, chain: p.chain, test: p.test, times: [], paid: 0 };
			e.times.push(Date.parse(p.time));
			e.paid = round2(e.paid + p.amount);
			payerMap.set(k, e);
		}
		const payers = [...payerMap.values()]
			.map((e) => ({
				address: e.address,
				chain: e.chain,
				test: e.test,
				pattern: e.test ? "Operator test (not counted)" : pattern(e.times),
				first: new Date(e.times[0]).toISOString(),
				last: new Date(e.times.at(-1)).toISOString(),
				calls: e.times.length,
				paid: e.paid,
			}))
			.sort((a, b) => a.test - b.test || b.calls - a.calls || b.paid - a.paid || a.first.localeCompare(b.first));
		const coverage = Object.fromEntries(
			chainIds.filter((c) => state[svc.id]?.[c]).map((c) => [c, state[svc.id][c].dataFrom ?? null]),
		);
		return {
			id: svc.id,
			name: svc.name,
			tagline: svc.tagline,
			description: svc.description,
			status: svc.status,
			since: svc.since,
			color: svc.color,
			chainsSince: svc.chainsSince ?? {},
			coverage,
			routes: svc.routes,
			howToPay: svc.howToPay,
			links: svc.links,
			health: healthById[svc.id] ?? null,
			totals: totalsOf(rows),
			byChain: byChain(ext),
			weeks: weeks.map((w) => ({ start: w.start, byChain: Object.fromEntries(
				chainIds.map((c) => [c, ext.filter((p) => p.chain === c && isoDate(weekStart(Date.parse(p.time))) === w.start).length]),
			) })),
			payers,
		};
	});

	// A payer that paid two or more services (same address on the same chain).
	const servicesByPayer = new Map();
	for (const p of paid) {
		const k = `${p.chain}:${p.payer}`;
		servicesByPayer.set(k, (servicesByPayer.get(k) ?? new Set()).add(p.service));
	}

	return {
		generatedAt: new Date(now).toISOString(),
		refreshHours: REFRESH_HOURS,
		portfolio: config.portfolio,
		chains: Object.fromEntries(chainIds.map((c) => [c, { label: CHAINS[c].label, protocols: CHAINS[c].protocols, address: CHAINS[c].address, tx: CHAINS[c].tx }])),
		totals: {
			...totalsOf(payments),
			servicesLive: config.services.filter((s) => s.status === "live").length,
			routes: config.services.reduce((n, s) => n + (s.status === "live" ? s.routes.length : 0), 0),
			crossServicePayers: [...servicesByPayer.values()].filter((s) => s.size > 1).length,
		},
		byChain: byChain(paid),
		weeks: weeks.map(({ start, byService }) => ({ start, byService })),
		services,
	};
}

// --- main ---
const config = await readJson("services.json");
const state = await readJson("data/state.json", {});
const payments = await readJson("data/payments.json", []);
const index = new Map(payments.map((p, i) => [txKey(p.chain, p.tx), i]));
const errors = [];
const healthById = {};

for (const svc of config.services) {
	console.log(`${svc.id}`);
	const svcState = (state[svc.id] ??= {});
	const tests = new Set((svc.testPayers ?? []).map((a) => (a.startsWith("0x") ? a.toLowerCase() : a)));
	const ignore = svc.ignoreTxs ?? {};
	for (const chainId of Object.keys(CHAINS)) {
		const hasAddress = chainId === "solana" ? svc.payTo?.solanaTokenAccount : svc.payTo?.[chainId];
		if (!hasAddress) continue;
		const cursor = (svcState[chainId] ??= { dataFrom: svc.chainsSince?.[chainId] ?? svc.since });
		const found = [];
		try {
			if (chainId === "solana") await collectSolana(svc, cursor, found);
			else await collectEvm(chainId, svc, cursor, found);
		} catch (e) {
			errors.push(`${svc.id}/${chainId}: ${e.message}`);
			console.error(`  ${chainId}: ERROR ${e.message}`);
		}
		const prices = new Set((svc.routes ?? []).map((r) => Number(r.price)));
		let added = 0;
		for (const row of found) {
			if (ignore[row.tx]) continue;
			if (!prices.has(row.amount)) console.warn(`  ${chainId}: ${row.tx} amount ${row.amount} matches no route price`);
			const key = txKey(row.chain, row.tx);
			if (index.has(key)) {
				// Seen before (e.g. from the seed): fill in on-chain detail, keep the row.
				const i = index.get(key);
				payments[i] = { ...payments[i], ...row, test: payments[i].test };
			} else {
				index.set(key, payments.length);
				payments.push(row);
				added++;
			}
		}
		console.log(`  ${chainId}: ${found.length} transfer(s), ${added} new`);
	}
	// Re-apply config on every run so edits to testPayers / ignoreTxs take effect.
	for (let i = payments.length - 1; i >= 0; i--) {
		const p = payments[i];
		if (p.service !== svc.id) continue;
		if (ignore[p.tx]) payments.splice(i, 1);
		else p.test = tests.has(p.payer);
	}
	healthById[svc.id] = await health(svc);
}

payments.sort((a, b) => a.time.localeCompare(b.time) || a.tx.localeCompare(b.tx));
await writeJson("data/payments.json", payments);
await writeJson("data/state.json", state, 2);
const summary = summarize(config, payments, state, healthById);
summary.collector = { errors };
await writeJson("data/summary.json", summary);
console.log(`done: ${payments.length} payment row(s), ${errors.length} error(s)`);
if (errors.length) process.exit(1);
