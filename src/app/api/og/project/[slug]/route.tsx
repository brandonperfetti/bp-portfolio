import { getCmsProjectBySlug } from '@/lib/cms/projectsRepo'
import { renderOgCard } from '@/lib/og/card'

type RouteContext = { params: Promise<{ slug: string }> }

/**
 * The generated share card for a project's case study, `/projects/[slug]`
 * (#582), following the article and page cards.
 *
 * @remarks Renders only for a published project with a case study, the same
 * set the page serves; any other slug 404s rather than emitting a card for a
 * page that does not exist.
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { slug } = await params
  const project = await getCmsProjectBySlug(slug)
  if (!project) {
    return new Response('Not found', { status: 404 })
  }
  return renderOgCard(project.title)
}
