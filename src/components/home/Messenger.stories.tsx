import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { expect, userEvent, within } from 'storybook/test'

import { MAILING_LIST_OPT_IN_LABEL } from '@/lib/email/mailingListOptIn'

import { Messenger } from './Messenger'

/**
 * The "Send a message" contact form on its own. In a page it is the
 * `contactForm` block: see `PageBuilder/RenderBlocks`.
 */
const meta = {
  title: 'Home/Messenger',
  component: Messenger,
  decorators: [
    (Story) => (
      <div className="max-w-md p-6">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Messenger>

export default meta
type Story = StoryObj<typeof meta>

/** Each field, its visible label and the `/api/contact` key it is named for. */
const FIELDS = [
  ['Full name', 'fullname'],
  ['Email address', 'email'],
  ['Subject', 'subject'],
  ['Message', 'message'],
] as const

/**
 * Every field has a visible label tied to it and a `name` equal to its
 * `/api/contact` key (#456); a click on a label focuses its field.
 */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    for (const [label, name] of FIELDS) {
      const field = canvas.getByLabelText(label)
      await expect(field).toHaveAttribute('name', name)
      await expect(field).toBeRequired()
      // The label stays on screen; there is no placeholder to stand in for it.
      await expect(field).not.toHaveAttribute('placeholder')
      await userEvent.click(canvas.getByText(label, { selector: 'label' }))
      await expect(field).toHaveFocus()
    }

    await expect(
      canvas.getByRole('checkbox', { name: MAILING_LIST_OPT_IN_LABEL }),
    ).toHaveAttribute('name', 'subscribe')
  },
}

/** Filled in, so both themes can be checked with text in every field. */
export const Filled: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(canvas.getByLabelText('Full name'), 'Ada Reader')
    await userEvent.type(
      canvas.getByLabelText('Email address'),
      'reader@example.test',
    )
    await userEvent.type(canvas.getByLabelText('Subject'), 'Hello')
    await userEvent.type(canvas.getByLabelText('Message'), 'A question.')
    await expect(canvas.getByLabelText('Message')).toHaveValue('A question.')
  },
}
