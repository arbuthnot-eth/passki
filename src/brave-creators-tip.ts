/**
 * Public Brave Creators tip page for passki.xyz.
 *
 * Publishers routes `GET /c/:public_identifier` (and the Next.js page
 * `/[locale]/c/[public_identifier]`) to the contribution page. The slug
 * is Channel#web3_subdirectory = public_name || public_identifier.
 * Public host: https://creators.brave.com (https://publishers.basicattentiontoken.org
 * also serves the same path). `/c/foo` 307s to `/en/c/foo`.
 *
 * BRAVE_CREATORS_TIP_SLUG is the intended custom public_name (`passki`).
 * The live API still 404s that slug until the Shareable URL is set and
 * a crypto address is connected (PublicChannel also 404s when
 * crypto_addresses is empty or the publisher is not brave_payable?).
 * The 10-char auto public_identifier can be substituted here if needed;
 * the channel UUID is not a valid public slug.
 *
 * https://passki.xyz/tip is the stable on-site URL (Worker-first 302).
 */
export const BRAVE_CREATORS_TIP_PATH = '/tip';

export const BRAVE_CREATORS_TIP_SLUG = 'passki';

export const BRAVE_CREATORS_TIP_URL =
  `https://creators.brave.com/c/${BRAVE_CREATORS_TIP_SLUG}`;
