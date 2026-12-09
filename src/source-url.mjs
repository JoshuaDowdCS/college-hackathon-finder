export function normalizeSource(value, { preserveFragment = false } = {}) {
  const url = new URL(value);
  if (!preserveFragment) url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (key.startsWith('utm_') || key === 'fbclid') url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.href;
}
