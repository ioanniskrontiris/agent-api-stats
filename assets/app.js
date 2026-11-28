// Renders index.html (overview) and service.html?id=<id> from data/summary.json.
// No build step, no dependencies. All values are escaped before they reach HTML.

const CHAIN_COLORS = { base: "var(--base)", tempo: "var(--tempo)", solana: "var(--solana)" };
const FALLBACK_COLORS = ["#2F5BD3", "#7A4FC9", "#B83A5E", "#3D7A2E", "#8A6A12"];

const esc = (v) =>
	String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (n) => "$" + (Number(n) || 0).toFixed(2);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso) => {
	const d = new Date(iso);
	return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};
const dayYear = (iso) => `${day(iso)} ${new Date(iso).getUTCFullYear()}`;
const hhmm = (iso) => new Date(iso).toISOString().slice(11, 16);
const stamp = (iso) => `${dayYear(iso)}, ${hhmm(iso)} UTC`;
const short = (a) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const serviceColor = (svc, i) => svc.color || FALLBACK_COLORS[i % FALLBACK_COLORS.length];

// Smallest "nice" axis maximum (1, 2, 4, 5, 8 x 10^k) at or above v.
function niceMax(v, integer) {
	if (integer) {
		for (const m of [2, 4, 6, 8, 10, 20, 40, 60, 80, 100, 200, 400, 600, 800, 1000]) if (v <= m) return m;
		return Math.ceil(v / 1000) * 1000;
	}
	if (v <= 0) return 0.04;
	const k = 10 ** Math.floor(Math.log10(v));
	for (const m of [1, 2, 4, 5, 8, 10]) if (v <= m * k + 1e-9) return m * k;
	return 10 * k;
}

function statCard(label, value, note) {
	return `<div class="card stat"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div><div class="stat-note">${esc(note)}</div></div>`;
}

function header({ eyebrow, title, lede, meta }) {
	return `<header class="top">
		<div class="top-main">${eyebrow}<h1>${esc(title)}</h1><div class="lede">${esc(lede)}</div></div>
		<div class="meta">${meta}</div>
	</header>`;
}

// Weekly stacked bars. series: [{key, label, color}], weeks: [{start, values: {key: n}}].
function weeklyChart({ weeks, series, money }) {
	const totals = weeks.map((w) => series.reduce((s, x) => s + (w.values[x.key] || 0), 0));
	const max = niceMax(Math.max(0, ...totals), !money);
	const fmt = (n) => (money ? (n === 0 ? "$0" : usd(n)) : String(n));
	const cols = weeks
		.map((w, i) => {
			const t = totals[i];
			const parts = series
				.filter((x) => w.values[x.key] > 0)
				.map((x) => {
					const v = w.values[x.key];
					return `<div style="height:${((v / max) * 200).toFixed(1)}px;background:${esc(x.color)}" title="${esc(`${x.label}: ${fmt(v)}`)}"></div>`;
				})
				.join("");
			return `<div class="col" title="${esc(`Week of ${day(w.start)}: ${fmt(t)}`)}">
				<span class="col-label">${t > 0 ? esc(fmt(t)) : ""}</span>
				<div class="bar">${parts}</div>
			</div>`;
		})
		.join("");
	const summary = weeks.map((w, i) => `${day(w.start)}: ${fmt(totals[i])}`).join(", ");
	return `<div class="chart" role="img" aria-label="${esc(summary)}">
		<div class="y-axis"><span>${esc(fmt(max))}</span><span>${esc(fmt(money ? max / 2 : max / 2))}</span><span>${money ? "$0" : "0"}</span></div>
		<div class="plot-wrap">
			<div class="plot">${cols}</div>
			<div class="x-axis">${weeks.map((w) => `<div>${esc(day(w.start))}</div>`).join("")}</div>
		</div>
	</div>`;
}

function legend(series) {
	return `<div class="legend">${series.map((s) => `<span><span class="swatch" style="background:${esc(s.color)}"></span>${esc(s.label)}</span>`).join("")}</div>`;
}

function shareBar(label, right, fraction, color) {
	const w = Math.max(0, Math.min(1, fraction)) * 100;
	return `<div class="share">
		<div class="share-head"><span>${esc(label)}</span><b>${esc(right)}</b></div>
		<div class="track">${w > 0 ? `<div style="width:${w.toFixed(1)}%;background:${esc(color)}"></div>` : ""}</div>
	</div>`;
}

const chainName = (s, c) => `${s.chains[c].label} · ${s.chains[c].protocols}`;
const updatedLine = (s) => `Last updated ${stamp(s.generatedAt)}`;
const refreshLine = (s) => `Refreshes every ${s.refreshHours} h`;

// ---------- overview ----------
function renderOverview(s) {
	const t = s.totals;
	document.title = `${s.portfolio.name} · live stats`;
	const services = s.services.map((svc, i) => ({ ...svc, color: serviceColor(svc, i) }));

	const cards = services
		.map((svc) => {
			const live = svc.status === "live";
			const counts = svc.weeks.map((w) => Object.values(w.byChain).reduce((a, b) => a + b, 0));
			const top = Math.max(1, ...counts);
			const spark = counts
				.map((n, i) => `<div style="height:${Math.max((n / top) * 100, 4).toFixed(0)}%;background:${esc(svc.color)};opacity:${n ? 1 : 0.25}" title="${esc(`Week of ${day(svc.weeks[i].start)}: ${plural(n, "call")}`)}"></div>`)
				.join("");
			const last = svc.totals.lastPayment;
			return `<a class="card service" href="service.html?id=${encodeURIComponent(svc.id)}">
				<div class="service-head">
					<div><div class="service-name">${esc(svc.name)}</div><div class="service-tag">${esc(svc.tagline)}</div></div>
					<span class="pill${live ? "" : " off"}"><span class="dot"></span>${live ? "Live" : esc(svc.status)}</span>
				</div>
				<div class="mini">
					<div><span>Revenue</span><span>${usd(svc.totals.revenue)}</span></div>
					<div><span>Calls</span><span>${svc.totals.calls}</span></div>
					<div><span>Payers</span><span>${svc.totals.payers}</span></div>
				</div>
				<div class="spark" aria-label="Paid calls per week, last ${counts.length} weeks">${spark}</div>
				<div class="service-foot"><span>${last ? `Last payment ${esc(day(last.time))} · ${esc(s.chains[last.chain].label)}` : "No payments yet"}</span><b>Details →</b></div>
			</a>`;
		})
		.join("");

	const series = services.map((svc) => ({ key: svc.id, label: svc.name, color: svc.color }));
	const weeks = s.weeks.map((w) => ({
		start: w.start,
		values: Object.fromEntries(services.map((svc) => [svc.id, w.byService[svc.id]?.revenue || 0])),
	}));
	const chainShares = Object.keys(s.chains)
		.map((c) => shareBar(chainName(s, c), t.revenue ? `${Math.round((s.byChain[c].revenue / t.revenue) * 100)}%` : "0%", t.revenue ? s.byChain[c].revenue / t.revenue : 0, CHAIN_COLORS[c]))
		.join("");

	return `
	${header({
		eyebrow: `<div class="eyebrow">${esc(s.portfolio.eyebrow)}</div>`,
		title: `${s.portfolio.name} · live stats`,
		lede: s.portfolio.tagline,
		meta: `<div>${esc(updatedLine(s))}</div><div>${esc(refreshLine(s))}</div>`,
	})}
	<section class="stats">
		${statCard("Revenue, all services", usd(t.revenue), "excl. operator tests")}
		${statCard("Paid calls", t.calls, `${t.calls7d} in the last 7 days`)}
		${statCard("Services live", t.servicesLive, plural(t.routes, "paid route"))}
		${statCard("Distinct payers", t.payers, `${t.repeatPayers} paid more than once`)}
		${statCard("Cross-service payers", t.crossServicePayers, "paid for 2+ services")}
	</section>
	<section class="section">
		<h2>Services</h2>
		<div class="services">
			${cards}
			<div class="placeholder"><strong>More services coming</strong><p>A new service appears here as soon as it is added to the stats config with its own receiving addresses.</p></div>
		</div>
	</section>
	<section class="row">
		<div class="card wide">
			<div class="card-head"><h2>Revenue per week, by service</h2>${legend(series)}</div>
			${weeklyChart({ weeks, series, money: true })}
			<div class="note">Weeks start on Monday (UTC). Operator test payments are not counted.</div>
		</div>
		<div class="card narrow">
			<h2>How agents pay</h2>
			${chainShares}
			<div class="note">Share of revenue across all services. On Base, x402 and MPP look the same on-chain.</div>
		</div>
	</section>
	<footer>Figures come from public on-chain transfers to each service's own receiving addresses on Base, Tempo and Solana. Operator test payments are not counted. Informational only.</footer>`;
}

// ---------- service page ----------
function renderService(s, id) {
	const svc = s.services.find((x) => x.id === id);
	if (!svc) return errorBox(`No service with id “${id}”.`, true);
	document.title = `${svc.name} · ${s.portfolio.name} stats`;
	const t = svc.totals;
	const chains = Object.keys(s.chains);
	const h = svc.health;
	const coverageFrom = Object.values(svc.coverage).filter(Boolean).sort()[0];
	const status = h
		? `<div class="status-line"><span class="dot${h.up ? "" : " down"}"></span>Service ${h.up ? "up" : "not responding"}${h.dataAsOf ? ` · data as of ${esc(dayYear(h.dataAsOf))}` : ""}</div>`
		: "";

	const series = chains.map((c) => ({ key: c, label: `${s.chains[c].label} (${s.chains[c].protocols})`, color: CHAIN_COLORS[c] }));
	const weeks = svc.weeks.map((w) => ({ start: w.start, values: w.byChain }));

	const sinceNotes = chains
		.filter((c) => svc.chainsSince[c] && svc.chainsSince[c] > svc.since)
		.sort((a, b) => svc.chainsSince[b].localeCompare(svc.chainsSince[a]))
		.map((c) => `${s.chains[c].protocols === "MPP" ? "MPP on " : ""}${s.chains[c].label} since ${day(svc.chainsSince[c])}.`);
	const chainBars = chains
		.map((c) => shareBar(chainName(s, c), `${usd(svc.byChain[c].revenue)} · ${svc.byChain[c].calls}`, t.revenue ? svc.byChain[c].revenue / t.revenue : 0, CHAIN_COLORS[c]))
		.join("");
	const gaps = chains
		.filter((c) => svc.coverage[c] && (svc.chainsSince[c] || svc.since) < svc.coverage[c])
		.map((c) => `${s.chains[c].label} history before ${dayYear(svc.coverage[c])} is not loaded yet.`);

	const rows = svc.payers
		.map((p) => {
			const url = s.chains[p.chain].address + encodeURIComponent(p.address);
			return `<tr${p.test ? ' class="test"' : ""}>
				<td class="addr"><a href="${esc(url)}" title="${esc(p.address)}" target="_blank" rel="noopener">${esc(short(p.address))}</a><span class="chain-tag">${esc(s.chains[p.chain].label)}</span></td>
				<td>${esc(p.pattern)}</td>
				<td>${esc(day(p.first))}</td>
				<td>${esc(day(p.last))}</td>
				<td class="num">${p.calls}</td>
				<td class="num strong">${usd(p.paid)}</td>
			</tr>`;
		})
		.join("");

	const links = [
		["API docs", svc.links?.docs],
		["OpenAPI", svc.links?.openapi],
		["MPPScan", svc.links?.mppscan],
		["Health", svc.links?.health],
	]
		.filter(([, u]) => u)
		.map(([label, u]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(label)}</a>`)
		.join("");

	return `
	${header({
		eyebrow: `<a class="eyebrow" style="color:var(--link)" href="./">← All services</a>`,
		title: svc.name,
		lede: svc.description || svc.tagline,
		meta: `${status}<div>${esc(updatedLine(s))} · ${esc(refreshLine(s).toLowerCase())}</div>`,
	})}
	<section class="stats">
		${statCard("Revenue", usd(t.revenue), `${coverageFrom ? `since ${day(coverageFrom)} · ` : ""}excl. tests`)}
		${statCard("Paid calls", t.calls, `${t.calls7d} in the last 7 days`)}
		${statCard("Distinct payers", t.payers, "external wallets")}
		${statCard("Repeat payers", t.repeatPayers, "paid more than once")}
		${statCard("Last payment", t.lastPayment ? day(t.lastPayment.time) : "–", t.lastPayment ? `${hhmm(t.lastPayment.time)} UTC · ${s.chains[t.lastPayment.chain].label}` : "none yet")}
	</section>
	<section class="row">
		<div class="card wide">
			<div class="card-head"><h2>Paid calls per week</h2>${legend(series)}</div>
			${weeklyChart({ weeks, series, money: false })}
			<div class="note">Weeks start on Monday (UTC).${gaps.length ? " " + esc(gaps.join(" ")) : ""}</div>
		</div>
		<div class="card narrow">
			<h2>Revenue by chain</h2>
			${chainBars}
			<div class="note">${esc([...sinceNotes, "On Base, x402 and MPP look the same on-chain."].join(" "))}</div>
		</div>
	</section>
	<section class="card section">
		<div class="card-head"><h2>Payers</h2><div class="note">Wallet addresses are public on-chain data</div></div>
		${svc.payers.length ? `<div class="scroll"><table>
			<thead><tr><th>Wallet</th><th>Pattern</th><th>First paid</th><th>Last paid</th><th class="num">Calls</th><th class="num">Paid</th></tr></thead>
			<tbody>${rows}</tbody>
		</table></div>` : `<div class="note">No payments yet.</div>`}
	</section>
	<section class="row">
		<div class="card half">
			<h2>Prices</h2>
			<div>${svc.routes.map((r) => `<div class="price"><code>${esc(r.method)} ${esc(r.path)}</code><span>${usd(r.price)}</span></div>`).join("")}</div>
		</div>
		<div class="card half">
			<h2>How agents pay</h2>
			<p class="body-text">${esc(svc.howToPay)}</p>
			<div class="links">${links}</div>
		</div>
	</section>
	<footer>Figures come from public on-chain transfers to the service's receiving addresses on Base, Tempo and Solana. Test payments made by the operator are shown but not counted. Informational only.</footer>`;
}

function errorBox(message, backLink) {
	return `<div class="card error">${esc(message)}${backLink ? ` <a href="./">← All services</a>` : ""}</div>`;
}

async function main() {
	const root = document.getElementById("app");
	try {
		const res = await fetch("data/summary.json", { cache: "no-cache" });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const summary = await res.json();
		const page = document.body.dataset.page;
		root.innerHTML =
			page === "service" ? renderService(summary, new URLSearchParams(location.search).get("id") ?? "") : renderOverview(summary);
	} catch (e) {
		root.innerHTML = errorBox(`Could not load the stats data (${e.message}). Try again in a minute.`);
	}
}
main();
