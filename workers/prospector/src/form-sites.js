import suffixRules from "../../shared/public-suffix-rules.js";

const suffixes = new Set(suffixRules.trim().split("\n").map((rule) => {
  const prefix = rule.startsWith("!") ? "!" : rule.startsWith("*.") ? "*." : "";
  return prefix + new URL("https://" + rule.slice(prefix.length)).hostname;
}));

export function formSiteKey(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, "");
    if (!/^https?:$/.test(url.protocol) || !/^[a-z0-9.-]+$/.test(host) || /^(?:\d+\.){3}\d+$/.test(host)) return null;
    const labels = host.split(".");
    if (labels.some((label) => !label)) return null;
    let suffixLength = 1;
    for (let i = 0; i < labels.length; i++) {
      const suffix = labels.slice(i).join(".");
      if (suffixes.has("!" + suffix)) return suffix;
      const wildcard = i > 0 && suffixes.has("*." + suffix);
      if (wildcard || suffixes.has(suffix)) suffixLength = Math.max(suffixLength, labels.length - i + Number(wildcard));
    }
    return labels.length > suffixLength ? labels.slice(-suffixLength - 1).join(".") : null;
  } catch {
    return null;
  }
}

// Check both keys because a business website can redirect to a different registrable host.
export function formSitesAvailable(site, formSite, id = "NULL") {
  const domain = "rtrim(lower(s.value), '.')";
  const matches = (key) => `(${domain} = ${key} OR ${domain} LIKE '%.' || ${key} OR substr(${key}, -length(${domain}) - 1) = '.' || ${domain})`;
  return `${site} IS NOT NULL AND ${formSite} IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM suppression s WHERE ${matches(site)} OR ${matches(formSite)})
    AND NOT EXISTS (SELECT 1 FROM form_jobs used
      WHERE used.id IS NOT ${id} AND (used.state IN ('submitted', 'unconfirmed') OR used.reason = 'live_started')
        AND (used.site_key IN (${site}, ${formSite}) OR used.form_site_key IN (${site}, ${formSite})))`;
}
