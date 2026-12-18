import { describe, expect, test } from "bun:test"
import {
  collectPayloadFilepaths,
  descriptorMatchesFilter,
  inferIntentFileMime,
  INTENT_FORMATS,
  INTENT_KINDS,
  intersectFormatSpecs,
  negotiateIntentCandidate,
  payloadMatchesFormatSpec,
  validateIntentHandlerSpec,
  validateIntentListFilter,
  validateIntentPayload,
  validateIntentReceipt,
  validateIntentRequest,
} from "./intents"

describe("strict canonical intent registry and validators", () => {
  test("enforces closed canonical intents and handler spec contracts", () => {
    expect(INTENT_KINDS).toEqual([
      "data.open",
      "data.import",
      "data.edit",
      "data.convert",
      "data.pick",
    ])
    expect(INTENT_FORMATS).toHaveLength(11)

    // Reject arbitrary custom intent names
    expect(validateIntentHandlerSpec("notes.create", { accepts: ["text/plain"] })).toMatchObject({
      ok: false,
      code: "apps_invalid",
    })

    // data.import requires accepts and forbids produces
    expect(
      validateIntentHandlerSpec("data.import", {
        description: "Import notes",
        accepts: ["text/markdown", { format: "file/ref", mimeTypes: ["text/markdown"] }],
      }),
    ).toEqual({
      ok: true,
      value: {
        description: "Import notes",
        accepts: [
          { format: "text/markdown" },
          { format: "file/ref", mimeTypes: ["text/markdown"] },
        ],
        produces: [],
      },
    })
    expect(
      validateIntentHandlerSpec("data.import", {
        accepts: ["text/plain"],
        produces: ["text/plain"],
      }),
    ).toMatchObject({ ok: false, code: "apps_invalid" })

    // mimeTypes forbidden on non-MIME formats and wildcard */* rejected
    expect(
      validateIntentHandlerSpec("data.open", {
        accepts: [{ format: "text/plain", mimeTypes: ["text/plain"] }],
      }),
    ).toMatchObject({ ok: false, code: "apps_invalid" })
    expect(
      validateIntentHandlerSpec("data.open", {
        accepts: [{ format: "file/ref", mimeTypes: ["*/*"] }],
      }),
    ).toMatchObject({ ok: false, code: "apps_invalid" })

    // data.edit defaults produces to accepts
    const editSpec = validateIntentHandlerSpec("data.edit", {
      accepts: ["text/markdown", { format: "file/ref", mimeTypes: ["image/*"] }],
    })
    expect(editSpec).toEqual({
      ok: true,
      value: {
        accepts: [
          { format: "text/markdown" },
          { format: "file/ref", mimeTypes: ["image/*"] },
        ],
        produces: [
          { format: "text/markdown" },
          { format: "file/ref", mimeTypes: ["image/*"] },
        ],
      },
    })

    // data.convert requires both accepts and produces
    expect(validateIntentHandlerSpec("data.convert", { accepts: ["text/csv"] })).toMatchObject({
      ok: false,
      code: "apps_invalid",
    })

    // data.pick requires produces and forbids accepts
    expect(validateIntentHandlerSpec("data.pick", { produces: ["link/url"] })).toEqual({
      ok: true,
      value: { accepts: [], produces: [{ format: "link/url" }] },
    })
    expect(
      validateIntentHandlerSpec("data.pick", { accepts: ["text/plain"], produces: ["link/url"] }),
    ).toMatchObject({ ok: false, code: "apps_invalid" })
  })

  test("validates every canonical format payload strictly and rejects unknown keys", () => {
    const validPayloads = [
      { format: "text/plain", data: { text: "Hello", title: "Greeting" } },
      { format: "text/markdown", data: { markdown: "# Hi" } },
      { format: "text/html", data: { html: "<p>Hi</p>" } },
      { format: "text/csv", data: { csv: "a,b\n1,2", delimiter: ",", hasHeader: true } },
      { format: "text/code", data: { code: "const x = 1", language: "ts", filename: "a.ts" } },
      { format: "data/table", data: { columns: ["Name", "Score"], rows: [["Ada", 99]] } },
      { format: "data/json", data: { value: { nested: [1, true, null] } } },
      { format: "link/url", data: { url: "https://example.com/spec", title: "Spec" } },
      {
        format: "media/data-url",
        data: { dataUrl: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
      },
      {
        format: "file/ref",
        data: { path: "filepath:/home/agent/workspace/doc.pdf", mime: "application/pdf" },
      },
      {
        format: "file/refs",
        data: { files: [{ path: "filepath:/home/agent/workspace/a.png" }] },
      },
    ] as const

    for (const payload of validPayloads) {
      expect(validateIntentPayload(payload)).toMatchObject({ ok: true, value: payload })
    }

    // Reject unknown keys on wrapper and data
    expect(
      validateIntentPayload({ format: "text/plain", data: { text: "hi" }, extra: 1 }),
    ).toMatchObject({ ok: false, code: "apps_invalid_payload" })
    expect(
      validateIntentPayload({ format: "text/plain", data: { text: "hi", secret: "nope" } }),
    ).toMatchObject({ ok: false, code: "apps_invalid_payload" })

    // Reject malformed table row widths
    expect(
      validateIntentPayload({
        format: "data/table",
        data: { columns: ["a", "b"], rows: [[1]] },
      }),
    ).toMatchObject({ ok: false, code: "apps_invalid_payload" })

    // Reject unsafe URL schemes
    expect(
      validateIntentPayload({ format: "link/url", data: { url: "javascript:alert(1)" } }),
    ).toMatchObject({ ok: false, code: "apps_invalid_payload" })

    // Reject mismatched media/data-url mime
    expect(
      validateIntentPayload({
        format: "media/data-url",
        data: { dataUrl: "data:image/png;base64,AAAA", mime: "image/jpeg" },
      }),
    ).toMatchObject({ ok: false, code: "apps_invalid_payload" })

    // Reject non-filepath path in file/ref
    expect(
      validateIntentPayload({
        format: "file/ref",
        data: { path: "/home/agent/workspace/doc.pdf" },
      }),
    ).toMatchObject({ ok: false, code: "file_not_found" })
  })

  test("enforces closed-key IntentReceipt validation", () => {
    expect(validateIntentReceipt({ ok: true })).toEqual({ ok: true, value: { ok: true } })
    expect(validateIntentReceipt({ ok: true, count: 3, summary: "Imported" })).toEqual({
      ok: true,
      value: { ok: true, count: 3, summary: "Imported" },
    })
    expect(validateIntentReceipt({ ok: false })).toMatchObject({ ok: false, code: "apps_invalid_payload" })
    expect(validateIntentReceipt({ ok: true, count: -1 })).toMatchObject({ ok: false, code: "apps_invalid_payload" })
    expect(validateIntentReceipt({ ok: true, extra: 1 })).toMatchObject({ ok: false, code: "apps_invalid_payload" })
  })

  test("negotiates offers in receiver preference order, isolates inline vs file/ref, and intersects MIME types", () => {
    expect(inferIntentFileMime("filepath:/home/agent/workspace/report.PDF")).toBe("application/pdf")

    // Inline text/markdown never matches file/ref(text/markdown)
    expect(
      payloadMatchesFormatSpec(
        { format: "text/markdown", data: { markdown: "# hi" } },
        { format: "file/ref", mimeTypes: ["text/markdown"] },
      ),
    ).toBe(false)
    expect(
      payloadMatchesFormatSpec(
        { format: "file/ref", data: { path: "filepath:/home/agent/workspace/note.md" } },
        { format: "file/ref", mimeTypes: ["text/markdown"] },
      ),
    ).toBe(true)

    // Intersect wildcard + exact MIME
    expect(
      intersectFormatSpecs(
        [{ format: "file/ref", mimeTypes: ["image/*"] }],
        [{ format: "file/ref", mimeTypes: ["image/png", "application/pdf"] }],
      ),
    ).toEqual([{ format: "file/ref", mimeTypes: ["image/png"] }])

    // Multi-format offers: receiver preference wins
    const receiverSpec = validateIntentHandlerSpec("data.import", {
      accepts: ["text/markdown", "text/plain"],
    })
    if (!receiverSpec.ok) throw new Error("unexpected")
    const req = validateIntentRequest({
      intent: "data.import",
      offers: [
        { format: "text/plain", data: { text: "plain" } },
        { format: "text/markdown", data: { markdown: "# md" } },
      ],
    })
    if (!req.ok) throw new Error("unexpected")
    const negotiated = negotiateIntentCandidate(receiverSpec.value, req.value)
    expect(negotiated).toEqual({
      input: { format: "text/markdown", data: { markdown: "# md" } },
      format: "text/markdown",
      returns: [],
    })

    // Convert negotiation intersects returns with receiver produces
    const convertSpec = validateIntentHandlerSpec("data.convert", {
      accepts: ["data/table", "text/csv"],
      produces: ["text/markdown", "text/csv"],
    })
    if (!convertSpec.ok) throw new Error("unexpected")
    const convertReq = validateIntentRequest({
      intent: "data.convert",
      payload: { format: "data/table", data: { columns: ["a"], rows: [[1]] } },
      returns: ["text/html", "text/markdown"],
    })
    if (!convertReq.ok) throw new Error("unexpected")
    expect(negotiateIntentCandidate(convertSpec.value, convertReq.value)).toEqual({
      input: { format: "data/table", data: { columns: ["a"], rows: [[1]] } },
      format: "data/table",
      returns: [{ format: "text/markdown" }],
    })

    // collectPayloadFilepaths collects file/refs cleanly
    expect(
      collectPayloadFilepaths({
        format: "file/refs",
        data: {
          files: [
            { path: "filepath:/home/agent/workspace/a.pdf" },
            { path: "filepath:/home/agent/workspace/b.pdf" },
          ],
        },
      }),
    ).toEqual({
      refs: ["/home/agent/workspace/a.pdf", "/home/agent/workspace/b.pdf"],
      invalid: false,
    })

    // listIntents filter matching
    const filter = validateIntentListFilter({
      intent: "data.open",
      accepts: { format: "file/ref", mime: "image/png" },
    })
    expect(filter.ok).toBe(true)
    if (filter.ok) {
      expect(
        descriptorMatchesFilter(
          {
            intent: "data.open",
            app: "gallery:main",
            pluginId: "gallery",
            tabId: "main",
            title: "Gallery",
            accepts: [{ format: "file/ref", mimeTypes: ["image/*"] }],
            produces: [],
          },
          filter.value,
        ),
      ).toBe(true)
      expect(
        descriptorMatchesFilter(
          {
            intent: "data.open",
            app: "pdf:main",
            pluginId: "pdf",
            tabId: "main",
            title: "PDF",
            accepts: [{ format: "file/ref", mimeTypes: ["application/pdf"] }],
            produces: [],
          },
          filter.value,
        ),
      ).toBe(false)
    }
  })
})

test("edit defaults search for the first complete round trip, explicit returns keep receiver preference", () => {
  const spec = validateIntentHandlerSpec("data.edit", {
    accepts: ["text/markdown", "text/plain"], produces: ["text/plain"],
  })
  if (!spec.ok) throw new Error(spec.message)
  const offers = [
    { format: "text/markdown", data: { markdown: "# A" } },
    { format: "text/plain", data: { text: "A" } },
  ]
  for (const [returns, expected] of [[undefined, "text/plain"], [["text/plain"], "text/markdown"]] as const) {
    const req = validateIntentRequest({ intent: "data.edit", offers, returns })
    if (!req.ok) throw new Error(req.message)
    expect(negotiateIntentCandidate(spec.value, req.value)).toMatchObject({
      format: expected, returns: [{ format: "text/plain" }],
    })
  }
})

test("media requires complete canonical base64 including padding and unused bits", () => {
  const parse = (encoded: string) => validateIntentPayload({
    format: "media/data-url", data: { mime: "image/png", dataUrl: "data:image/png;base64," + encoded },
  })
  for (const valid of ["TQ==", "TWE=", "TWFu", "+/8="]) expect(parse(valid).ok).toBe(true)
  for (const bad of ["", "===", "T===", "TQ", "TQ=", "T=Q=", "AB==", "AA?=", "A".repeat(65536)]) {
    expect(parse(bad)).toMatchObject({ ok: false, code: "apps_invalid_payload" })
  }
})

test("invalid wire values never require string coercion or appear in validation errors", () => {
  for (const invalid of ["private value", { toString: "private value" }]) {
    for (const result of [
      validateIntentRequest({ intent: invalid }),
      validateIntentListFilter({ intent: invalid }),
      validateIntentListFilter({ accepts: invalid }),
      validateIntentPayload({ format: invalid, data: {} }),
      validateIntentHandlerSpec(invalid, {}),
      validateIntentHandlerSpec("data.open", { accepts: [invalid] }),
      validateIntentHandlerSpec("data.open", { accepts: [{ format: "file/ref", mimeTypes: [invalid] }] }),
    ]) {
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).not.toContain("private value")
    }
  }
})
