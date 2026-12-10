'use client'

import React, { useCallback, useEffect, useId } from 'react'
import { TextFieldClientProps } from 'payload'

import {
  useField,
  Button,
  TextInput,
  FieldError,
  FieldLabel,
  useDocumentInfo,
  useFormFields,
  useForm,
} from '@payloadcms/ui'

import {
  isSlugFrozenCollection,
  isSlugRoutedCollection,
  publicPathFor,
} from './slugPaths'

import './index.scss'

type SlugComponentProps = {
  fieldToUse: string
  checkboxFieldPath: string
} & TextFieldClientProps

/**
 * The full public path this document will be served at, for the read-only line
 * under the slug input (#148).
 *
 * @param collectionSlug - The collection being edited.
 * @param storedPath - The document's stored `path`, when it has one — every
 *   page, and a post that has been placed under one (#153).
 * @param slug - The slug currently in the form.
 * @returns The public path, or `null` when there is nothing useful to show.
 *
 * @remarks An editor who cannot see `/work/brytecore` cannot reason about
 * whether their edit moves a URL, which is the whole lesson of #120 — so this
 * shows the *resolved* path, not the bare slug.
 *
 * The ancestor prefix is taken from the stored `path` (everything before its
 * last segment) rather than resolved from the `parent` field, because the
 * parent's own path lives on the server and this is a client component. The
 * consequence is precise and worth stating: a slug edit is reflected live, and
 * a **parent change is reflected after save**. Every other case — a new
 * top-level page, a rename in place, a placed page being re-slugged — is exact.
 */
export const resolvedPublicPath = (
  collectionSlug: string | undefined,
  storedPath: unknown,
  slug: string | undefined,
): string | null => {
  if (!collectionSlug || !slug) return null
  // No stored path means the document is unplaced, and the two collections
  // differ on what that means: a top-level PAGE is served at `/<slug>`, an
  // unplaced POST at `/articles/<slug>` (#153). Synthesising `path: slug` here
  // would answer `/hello` for every article on the site, so the slug-only case
  // is handed to `publicPathFor` as a slug-only doc and the collection decides.
  if (typeof storedPath !== 'string' || !storedPath)
    return publicPathFor(collectionSlug, { slug })
  const prefix = storedPath.split('/').slice(0, -1).join('/')
  return publicPathFor(collectionSlug, {
    path: prefix ? `${prefix}/${slug}` : slug,
    slug,
  })
}

/**
 * The sentence shown under the slug input. Four states, each describing what
 * will actually happen on save — the old UI said only "Unlock"/"Lock", which
 * is what let an editor read "locked" as "frozen" when it meant "tracks the
 * title" (#120).
 *
 * The two unlocked sentences both say the slug stays editable, because it
 * does: `enforceSlugFreeze` returns early on `lock === false`, so an unlocked
 * slug is never frozen — not at first publish, not afterwards. The pre-publish
 * one used to promise a lock at publish that never happens, which is the
 * opposite of what the editor would then observe.
 *
 * A collection no route resolves (Work History, Certifications) gets its own
 * two sentences: its slug is an addressing key, so there is no URL to lock and
 * nothing redirects, and the routed sentences would promise both (#566).
 * Projects are unrouted but frozen at publish (#581), so a published,
 * locked project says the slug is held, not generated from the title. Any
 * published document keeps its slug when the title changes, because the
 * component stops deriving it once `hasPublishedDoc` is true, so a published,
 * locked Certification says so too.
 *
 * @param hasPublishedDoc - Whether a published version of this document exists.
 * @param locked - Current `slugLock` value.
 * @param routed - Whether a route on this site resolves the collection by
 *   slug (`isSlugRoutedCollection`). Defaults to `true`.
 * @param frozen - Whether `enforceSlugFreeze` holds the slug once published
 *   (`isSlugFrozenCollection`). Defaults to `routed`.
 */
export const slugFieldDescription = (
  hasPublishedDoc: boolean,
  locked: boolean,
  routed = true,
  frozen = routed,
): string => {
  if (!routed && frozen) {
    if (hasPublishedDoc) {
      return locked
        ? 'Locked since publish. Editing the title will not change it. An addressing key, not yet a URL on this site: unlock to rename, and nothing redirects.'
        : 'Unlocked. Saving a different slug changes how other systems name this entry, and nothing redirects.'
    }
    return locked
      ? 'Generated from the title until first publish, then locked. An addressing key, not yet a URL on this site, and nothing redirects.'
      : 'Set by hand. An addressing key, not yet a URL on this site: changing it changes how other systems name this entry, and nothing redirects.'
  }
  if (!routed) {
    if (hasPublishedDoc && locked) {
      return 'Kept since publish. Editing the title will not change it. An addressing key, not a URL on this site: unlock to change it, and nothing redirects.'
    }
    return locked
      ? 'Generated from the title. An addressing key, not a URL on this site: changing it changes how other systems name this entry, and nothing redirects.'
      : 'Set by hand. An addressing key, not a URL on this site: changing it changes how other systems name this entry, and nothing redirects.'
  }
  if (hasPublishedDoc) {
    return locked
      ? 'Locked to the published URL. Editing the title will not move it. Unlock to rename — the old URL keeps working via an automatic redirect.'
      : 'Unlocked. Saving a different slug moves the published URL, and the old one will redirect here.'
  }
  return locked
    ? 'Generated from the title. It locks to this URL when the document is first published.'
    : 'Set by hand. It stays editable after publish — a later rename moves the URL and redirects the old one here.'
}

/**
 * The `htmlAttributes` bag that points the slug input at its description,
 * and at its error while one shows.
 *
 * @param ids - The description's and the error's element ids, and the field's
 * required and error state.
 * @returns Props to spread onto `TextInput`'s underlying `<input>`.
 *
 * @remarks Exists because `@payloadcms/ui`'s `TextInput` does NOT associate a
 * description with its input. Measured against the pinned
 * `@payloadcms/ui@3.94.2` dist: `dist/fields/Text/Input.js` renders the
 * `<input>` with `data-rtl`, `disabled`, `id`, `name`, `onChange`, `onKeyDown`,
 * `placeholder`, `ref`, `type` and `value`, then spreads
 * `...(htmlAttributes ?? {})` — and emits no `aria-describedby` anywhere. Its
 * `description` prop is forwarded only to `FieldDescription`, whose
 * `dist/fields/FieldDescription/index.js` renders a bare `<div>` with a class
 * and no `id`, so there is nothing to point at even when that prop is used.
 * (`TextInput` itself never sets `aria-describedby`; it reaches the input
 * only through `htmlAttributes`.) This component sidesteps `description`
 * entirely and renders its own `<p>`, so without this the four-state sentence
 * that `slugFieldDescription` computes — the whole point of #120 — is visible
 * to sighted editors and silent to a screen reader on the input.
 *
 * The cast is the honest part. `htmlAttributes` is TYPED as
 * `{ autoComplete?: … }` only, but is SPREAD wholesale onto the `<input>` at
 * runtime, and last, so it can carry any attribute; the declared type is
 * narrower than the implementation. Casting here confines that one mismatch
 * to a documented helper instead of scattering it at the call site.
 *
 * The same bag carries the field's state, which `TextInput` does not put on
 * the `<input>` either (`@payloadcms/ui@3.94.2`): its `required` prop draws
 * only the label's asterisk, so a required slug gets `aria-required`; and
 * while Payload shows the field's error, the input is marked `aria-invalid`
 * and also described by the error text. Payload's `FieldError` renders that
 * text with no `id` (`dist/fields/FieldError/index.js`), so the component
 * wraps it in an element that has one (`errorId`).
 */
const slugInputAttributes = ({
  descriptionId,
  errorId,
  required = false,
  showError = false,
}: {
  descriptionId: string
  errorId: string
  required?: boolean
  showError?: boolean
}): React.ComponentProps<typeof TextInput>['htmlAttributes'] =>
  ({
    'aria-describedby': showError
      ? `${descriptionId} ${errorId}`
      : descriptionId,
    ...(required ? { 'aria-required': true } : {}),
    ...(showError ? { 'aria-invalid': true } : {}),
  }) as React.ComponentProps<typeof TextInput>['htmlAttributes']

/**
 * Admin slug input with a lock toggle.
 *
 * @remarks `slugLock` means "I do not hand-edit this slug" (see
 * `src/fields/slug/index.ts`). Before first publish that means the slug is
 * derived from `fieldToUse`; once a published version exists it means the slug
 * is frozen, so this component stops re-deriving — otherwise it would show the
 * editor a value that `enforceSlugFreeze` is going to revert on save.
 *
 * The server hook is the enforcement point; everything here is presentation.
 * `hasPublishedDoc` comes from `useDocumentInfo()` rather than the form's
 * `_status` field because `_status` flips to `'draft'` as soon as autosave
 * writes a version, which would wrongly resume title-tracking mid-edit on a
 * live document.
 */
export const SlugComponent: React.FC<SlugComponentProps> = ({
  field,
  fieldToUse,
  checkboxFieldPath: checkboxFieldPathFromProps,
  path,
  readOnly: readOnlyFromProps,
}) => {
  const { label } = field

  const checkboxFieldPath = path?.includes('.')
    ? `${path}.${checkboxFieldPathFromProps}`
    : checkboxFieldPathFromProps

  // `showError` is Payload's own flag for "this field failed validation on the
  // last submit"; without it a required slug that formats to nothing (#566)
  // fails only in a toast, with nothing at the field to say where or why.
  const { value, setValue, showError } = useField<string>({
    path: path || field.name,
  })

  const { dispatchFields } = useForm()
  const { collectionSlug, hasPublishedDoc } = useDocumentInfo()

  const storedPath = useFormFields(([fields]) => fields.path?.value)

  const checkboxValue = useFormFields(([fields]) => {
    return fields[checkboxFieldPath]?.value as string
  })

  const targetFieldValue = useFormFields(([fields]) => {
    return fields[fieldToUse]?.value as string
  })

  useEffect(() => {
    // Once published, the slug is frozen — never re-derive it from the title.
    if (hasPublishedDoc) return

    if (checkboxValue) {
      if (targetFieldValue) {
        const formattedSlug = targetFieldValue
          .replace(/ /g, '-')
          .replace(/[^\w-]+/g, '')
          .toLowerCase()

        if (value !== formattedSlug) setValue(formattedSlug)
      } else {
        if (value !== '') setValue('')
      }
    }
  }, [targetFieldValue, checkboxValue, setValue, value, hasPublishedDoc])

  const handleLock = useCallback(
    (e: React.MouseEvent<Element>) => {
      e.preventDefault()

      dispatchFields({
        type: 'UPDATE',
        path: checkboxFieldPath,
        value: !checkboxValue,
      })
    },
    [checkboxValue, checkboxFieldPath, dispatchFields],
  )

  const locked = Boolean(checkboxValue)
  const readOnly = readOnlyFromProps || locked
  // The field path keeps the ids readable and unique within one form; `useId`
  // keeps them unique across forms mounted at once. A Post and a Page opened
  // in its Parent drawer both have a top-level `slug`, and with path-only ids
  // the drawer's input pointed at the background form's description and
  // error.
  // Reduced to letters and digits so the id never depends on React's
  // delimiter format and is safe unescaped in `querySelector('#…')`.
  const instanceId = useId().replace(/[^A-Za-z0-9]/g, '')
  const fieldId = `field-${(path || field.name).replace(/\./g, '__')}-${instanceId}`
  const descriptionId = `${fieldId}-description`
  const errorId = `${fieldId}-error`
  const publicPath = resolvedPublicPath(collectionSlug, storedPath, value)

  return (
    <div className="field-type slug-field-component">
      <div className="label-wrapper">
        <FieldLabel
          htmlFor={`field-${path}`}
          label={label}
          required={Boolean(field.required)}
        />

        <Button className="lock-button" buttonStyle="none" onClick={handleLock}>
          {locked ? 'Unlock' : 'Lock'}
        </Button>
      </div>

      <TextInput
        value={value}
        onChange={setValue}
        path={path || field.name}
        readOnly={Boolean(readOnly)}
        required={Boolean(field.required)}
        showError={showError}
        // Payload's own error, inside an element `aria-describedby` can name.
        Error={
          <div id={errorId}>
            <FieldError path={path || field.name} showError={showError} />
          </div>
        }
        htmlAttributes={slugInputAttributes({
          descriptionId,
          errorId,
          required: Boolean(field.required),
          showError,
        })}
      />

      <p className="slug-field-description" id={descriptionId}>
        {publicPath ? (
          <>
            Served at <code>{publicPath}</code>.{' '}
          </>
        ) : null}
        {slugFieldDescription(
          Boolean(hasPublishedDoc),
          locked,
          !collectionSlug || isSlugRoutedCollection(collectionSlug),
          !collectionSlug || isSlugFrozenCollection(collectionSlug),
        )}
      </p>
    </div>
  )
}
