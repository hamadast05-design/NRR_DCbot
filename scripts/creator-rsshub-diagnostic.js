// Non-blocking startup probe for the private RSSHub TikTok route.
// This only reads the feed; it never writes to Discord or changes monitoring settings.
async function main() {
  const base = process.env.CREATOR_TIKTOK_RSS_BASE_URL;
  const handle = process.env.CREATOR_TIKTOK_DIAGNOSTIC_HANDLE || 'xyztame';

  if (!base) {
    console.log('[CreatorFeed][RSSHubProbe] SKIPPED: CREATOR_TIKTOK_RSS_BASE_URL is not configured.');
    return;
  }

  const url = base.replace(/\\/?$/, '/') + '@' + encodeURIComponent(handle);
  console.log('[CreatorFeed][RSSHubProbe] Checking private TikTok feed:', url);

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
    const body = await response.text();
    const titles = [...body.matchAll(/<title>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/title>/gi)]
      .map(match => match[1].replace(/<[^>]+>/g, '').trim())
      .filter(Boolean);

    console.log('[CreatorFeed][RSSHubProbe] HTTP', response.status, response.statusText);
    console.log('[CreatorFeed][RSSHubProbe] Content-Type:', response.headers.get('content-type') || 'unknown');
    console.log('[CreatorFeed][RSSHubProbe] Feed bytes:', Buffer.byteLength(body));
    console.log('[CreatorFeed][RSSHubProbe] Feed titles:', titles.slice(0, 5).join(' | ') || '(none found)');

    if (!response.ok) {
      console.warn('[CreatorFeed][RSSHubProbe] Provider responded, but the route returned a non-success status.');
    } else if (!/xml|rss|atom/i.test(response.headers.get('content-type') || '') && !/<(?:rss|feed)\\b/i.test(body)) {
      console.warn('[CreatorFeed][RSSHubProbe] HTTP succeeded, but the response does not look like an RSS/Atom feed.');
    } else {
      console.log('[CreatorFeed][RSSHubProbe] SUCCESS: RSSHub is reachable and returned feed content.');
    }
  } catch (error) {
    console.error('[CreatorFeed][RSSHubProbe] FAILED:', error?.cause?.message || error?.message || String(error));
  }
}

main().catch(error => {
  console.error('[CreatorFeed][RSSHubProbe] Unexpected diagnostic error:', error?.message || String(error));
});
