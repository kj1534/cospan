const pad = (number) => String(number).padStart(2, '0');

export function formatLocalDateTime(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return null;
  const year = String(date.getFullYear()).padStart(4, '0');
  const day = `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${day} ${time}`;
}

export function formatCountdown(resetAtSec, nowMs = Date.now()) {
  if (!Number.isFinite(resetAtSec)) return null;
  const diffSec = Math.floor(resetAtSec - nowMs / 1000);
  if (diffSec <= 0) return 'now';
  if (diffSec < 60) return 'in <1m';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `in ${days}d${hours > 0 ? ` ${hours}h` : ''}`;
  if (hours > 0) return `in ${hours}h${mins > 0 ? ` ${mins}m` : ''}`;
  return `in ${mins}m`;
}

export function quotaResetFields(resetAtSec, nowMs) {
  const date = new Date(Number.isFinite(resetAtSec) ? resetAtSec * 1000 : NaN);
  const local = formatLocalDateTime(date);
  return {
    resets_at: local ? resetAtSec : null,
    resets_at_local: local,
    resets_in: local ? formatCountdown(resetAtSec, nowMs) : null,
  };
}

function resetSuffix({ resets_at_local: local, resets_in: countdown }, localDay) {
  if (!local && !countdown) return '';
  if (!local) return ` (resets ${countdown})`;
  const shortLocal = local.slice(local.slice(0, 10) === localDay ? 11 : 5, 16);
  return ` (resets ${shortLocal}${countdown ? `, ${countdown}` : ''})`;
}

function formatCodexWindow(label, window, localDay) {
  if (!window) return `${label}=unknown`;
  const remaining = Number(window.remaining_percent.toFixed(2));
  return `${label}=${remaining}% left${resetSuffix(window, localDay)}`;
}

function formatCodex(result, label, localDay) {
  const source = result.snapshot_at ? `${result.source} ${result.snapshot_at}` : result.source;
  const windows = [
    formatCodexWindow('5h', result.window_5h, localDay),
    formatCodexWindow('7d', result.window_7d, localDay),
  ];
  const ordinary = `ordinary_allowed=${result.ordinary_usage_allowed ?? 'unknown'}`;
  const plan = result.plan_type ? ` (plan=${result.plan_type})` : '';
  return `${label} (${source}): ${windows.join(', ')}, ${ordinary}${plan}`;
}

function formatCodebuddy(result, label, localDay) {
  const source = [result.source, result.kind, result.domain].filter(Boolean).join(', ');
  const credits =
    result.total_credits != null
      ? `remaining=${result.remaining_credits}/${result.total_credits}`
      : result.remaining_credits != null
        ? `remaining=${result.remaining_credits}`
        : `used=${result.used_credits ?? 'unknown'}`;
  const packages =
    result.kind === 'personal' && result.package_count != null
      ? `, pkgs=${result.package_count}`
      : '';
  return `${label} (${source}): ${credits}${packages}${resetSuffix(result, localDay)}`;
}

function formatPiWindow(window, localDay) {
  const percent =
    window.remaining_percent == null ? 'unknown' : `${window.remaining_percent}% left`;
  const amount =
    window.display ??
    (window.amount != null && window.limit != null
      ? `${window.amount} / ${window.limit}`
      : `${window.amount ?? 'unknown'}`);
  const unit = window.unit ? ` ${window.unit}` : '';
  const runsOut =
    window.runs_out_in == null
      ? ''
      : window.runs_out_in === 'now'
        ? ', ran out'
        : `, runs out ${window.runs_out_in}`;
  return `${window.name} ${percent} (${amount}${unit})${resetSuffix(window, localDay)}${runsOut}`;
}

function formatPiUpstream(upstream, localDay) {
  const head = [upstream.provider, upstream.name !== upstream.provider ? upstream.name : null]
    .filter(Boolean)
    .join(' ');
  if (upstream.error) return `${head}: error - ${upstream.error}`;
  const meta = [upstream.plan, upstream.user].filter(Boolean).join(', ');
  const windows = upstream.windows.map((window) => formatPiWindow(window, localDay));
  const body = windows.length > 0 ? windows.join('; ') : 'no quota windows reported';
  return `${head}${meta ? ` (${meta})` : ''}: ${body}`;
}

// pi aggregates several Magpie upstreams, so it renders as a header plus indented lines.
function formatPi(result, label, localDay) {
  if (result.upstream_count === 0) {
    return [`${label} (${result.source}): no upstream quotas`];
  }
  const plural = result.upstream_count === 1 ? '' : 's';
  const header = `${label} (${result.source}): ${result.upstream_count} upstream${plural}`;
  return [
    header,
    ...result.upstreams.map((upstream) => `  ${formatPiUpstream(upstream, localDay)}`),
  ];
}

const OK_FORMATTERS = { codex: formatCodex, codebuddy: formatCodebuddy };

export function formatQuotaLines(results, queriedAt) {
  const localDay = formatLocalDateTime(new Date(queriedAt))?.slice(0, 10);
  return results.flatMap((result) => {
    const label = `${result.target} [${result.account}]`;
    if (!result.ok) return [`${label} (${result.source || 'error'}): error - ${result.error}`];
    if (result.target === 'pi') return formatPi(result, label, localDay);
    const formatter = OK_FORMATTERS[result.target];
    return [formatter ? formatter(result, label, localDay) : `${label} (${result.source}): ok`];
  });
}
