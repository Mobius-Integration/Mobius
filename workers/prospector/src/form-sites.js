import { hostOf, rootOf } from "./contacts.js";

export const formSiteKey = (value) => rootOf(hostOf(value)) || null;

// Check both keys because a business website can redirect to a different root host.
export function formSitesAvailable(site, formSite, id = "NULL") {
  const domain = "rtrim(lower(s.value), '.')";
  const matches = (key) => `(${domain} = ${key} OR ${domain} LIKE '%.' || ${key} OR substr(${key}, -length(${domain}) - 1) = '.' || ${domain})`;
  return `${site} IS NOT NULL AND ${formSite} IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM suppression s WHERE ${matches(site)} OR ${matches(formSite)})
    AND NOT EXISTS (SELECT 1 FROM form_jobs used
      WHERE used.id IS NOT ${id} AND used.state IN ('claimed', 'dry_run')
        AND (used.site_key IN (${site}, ${formSite}) OR used.form_site_key IN (${site}, ${formSite})))`;
}
