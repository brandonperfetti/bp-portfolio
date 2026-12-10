const DEFAULT_SITE_URL = 'https://brandonperfetti.com'
/** Description for installations where Site Settings has no default SEO copy. */
export const SITE_DESCRIPTION =
  'Brandon Perfetti is a senior software engineer focused on AI-assisted development, building web applications and directing and verifying the work of AI agents.'
export const DEFAULT_SOCIAL_IMAGE =
  'https://res.cloudinary.com/dgwdyrmsn/image/upload/v1684298666/image-1_ebktnx.jpg'

export function getSiteUrl() {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? DEFAULT_SITE_URL
  return siteUrl.endsWith('/') ? siteUrl.slice(0, -1) : siteUrl
}
