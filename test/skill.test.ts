import { describe, expect, test } from "bun:test"
import { isAbsolute } from "node:path"

import { loadBundledSkill, parseSkillMarkdown } from "../src/skill.ts"

describe("loadBundledSkill", () => {
  test("loads the bundled backstop skill with contract-aligned content", async () => {
    const skill = await loadBundledSkill()

    expect(skill.id).toBe("backstop")
    expect(skill.name).toBe("backstop")
    expect(skill.description.length).toBeGreaterThan(0)
    expect(isAbsolute(skill.path)).toBe(true)
    expect(skill.path.endsWith("skills/backstop/SKILL.md")).toBe(true)

    for (const reference of [
      "backstop_check",
      "pre-edit",
      "stuck",
      "pre-done",
      "oracle",
      "general",
      "fallback: true",
    ]) {
      expect(skill.content).toContain(reference)
    }
  })
})

describe("parseSkillMarkdown", () => {
  test("parses unquoted frontmatter scalars", () => {
    const parsed = parseSkillMarkdown(
      ["---", "name: backstop", "description: A focused skill.", "---", "", "Body text.", ""].join("\n"),
    )

    expect(parsed.name).toBe("backstop")
    expect(parsed.description).toBe("A focused skill.")
    expect(parsed.content).toBe("Body text.")
  })

  test("unquotes double-quoted scalars with escaped quotes and backslashes", () => {
    const parsed = parseSkillMarkdown(
      [
        "---",
        'name: "back\\"stop"',
        'description: "Handles \\"quoted\\" text and a\\ttab."',
        "---",
        "Body.",
      ].join("\n"),
    )

    expect(parsed.name).toBe('back"stop')
    expect(parsed.description).toBe('Handles "quoted" text and a\ttab.')
  })

  test("unquotes single-quoted scalars with doubled quotes", () => {
    const parsed = parseSkillMarkdown(
      ["---", "name: 'backstop'", "description: 'It''s a skill.'", "---", "Body."].join("\n"),
    )

    expect(parsed.name).toBe("backstop")
    expect(parsed.description).toBe("It's a skill.")
  })

  test("handles CRLF line endings and strips leading blank body lines", () => {
    const parsed = parseSkillMarkdown(
      ["---", "name: backstop", "description: CRLF skill.", "---", "", "", "Line one.", "Line two.", ""].join("\r\n"),
    )

    expect(parsed.name).toBe("backstop")
    expect(parsed.description).toBe("CRLF skill.")
    expect(parsed.content).toBe("Line one.\nLine two.")
  })

  test("rejects markdown without frontmatter", () => {
    expect(() => parseSkillMarkdown("# Just markdown\n\nBody.")).toThrow(/frontmatter/i)
  })

  test("rejects unclosed frontmatter", () => {
    expect(() => parseSkillMarkdown("---\nname: backstop\ndescription: Unclosed.")).toThrow(/unclosed/i)
  })

  test("rejects a missing name field", () => {
    expect(() => parseSkillMarkdown("---\ndescription: No name.\n---\nBody.")).toThrow(/name/i)
  })

  test("rejects a missing description field", () => {
    expect(() => parseSkillMarkdown("---\nname: backstop\n---\nBody.")).toThrow(/description/i)
  })

  test("rejects an empty name value", () => {
    expect(() => parseSkillMarkdown('---\nname: ""\ndescription: Empty name.\n---\nBody.')).toThrow(/name/i)
  })

  test("rejects an empty body", () => {
    expect(() => parseSkillMarkdown("---\nname: backstop\ndescription: No body.\n---\n\n\n")).toThrow(/body/i)
  })
})
