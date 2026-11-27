import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

import { Skill } from "@opencode/plugin"

/** A skill parsed from markdown and resolved to its source file. */
export interface LoadedSkill {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly path: string
  readonly content: string
}

/** Parses the leading YAML frontmatter and body of a skill markdown file. */
export function parseSkillMarkdown(markdown: string): {
  readonly name: string
  readonly description: string
  readonly content: string
} {
  const normalized = markdown.replace(/\r\n/g, "\n")
  const lines = normalized.split("\n")

  if (lines[0]?.trim() !== "---") {
    throw new Error("Skill markdown must start with YAML frontmatter delimited by '---'.")
  }

  const closingIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---")
  if (closingIndex === -1) {
    throw new Error("Skill markdown has unclosed YAML frontmatter: missing closing '---'.")
  }

  const fields = new Map<string, string>()
  for (const line of lines.slice(1, closingIndex)) {
    const match = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
    if (!match) continue

    const key = match[1]
    const rawValue = match[2] ?? ""
    if (key !== "name" && key !== "description") continue

    fields.set(key, parseFrontmatterScalar(rawValue, key))
  }

  const name = requireField(fields, "name")
  const description = requireField(fields, "description")

  const content = lines
    .slice(closingIndex + 1)
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd()

  if (content.length === 0) {
    throw new Error("Skill markdown has no body content after the frontmatter.")
  }

  return { name, description, content }
}

function requireField(fields: ReadonlyMap<string, string>, key: string): string {
  const value = fields.get(key)
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`Skill frontmatter is missing a non-empty "${key}" field.`)
  }
  return value
}

function parseFrontmatterScalar(rawValue: string, key: string): string {
  const value = rawValue.trim()

  if (value.startsWith('"')) {
    if (value.length < 2 || !value.endsWith('"')) {
      throw new Error(`Skill frontmatter "${key}" has an unterminated double-quoted value.`)
    }
    return unescapeDoubleQuoted(value.slice(1, -1), key)
  }

  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) {
      throw new Error(`Skill frontmatter "${key}" has an unterminated single-quoted value.`)
    }
    return value.slice(1, -1).replace(/''/g, "'")
  }

  return value
}

function unescapeDoubleQuoted(value: string, key: string): string {
  let result = ""

  for (let index = 0; index < value.length; index++) {
    const character = value[index]!

    if (character !== "\\") {
      if (character === '"') {
        throw new Error(`Skill frontmatter "${key}" contains an unescaped double quote.`)
      }
      result += character
      continue
    }

    index++
    const escape = value[index]
    if (escape === undefined) {
      throw new Error(`Skill frontmatter "${key}" ends with an incomplete escape sequence.`)
    }

    switch (escape) {
      case '"':
        result += '"'
        break
      case "\\":
        result += "\\"
        break
      case "/":
        result += "/"
        break
      case "b":
        result += "\b"
        break
      case "f":
        result += "\f"
        break
      case "n":
        result += "\n"
        break
      case "r":
        result += "\r"
        break
      case "t":
        result += "\t"
        break
      case "0":
        result += "\0"
        break
      case "u": {
        const hex = value.slice(index + 1, index + 5)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new Error(`Skill frontmatter "${key}" has an invalid \\u escape sequence.`)
        }
        result += String.fromCharCode(Number.parseInt(hex, 16))
        index += 4
        break
      }
      case "x": {
        const hex = value.slice(index + 1, index + 3)
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          throw new Error(`Skill frontmatter "${key}" has an invalid \\x escape sequence.`)
        }
        result += String.fromCharCode(Number.parseInt(hex, 16))
        index += 2
        break
      }
      default:
        throw new Error(`Skill frontmatter "${key}" has an unsupported escape sequence "\\${escape}".`)
    }
  }

  return result
}

/** The bundled backstop skill markdown shipped with the package. */
export const DEFAULT_SKILL_URL = new URL("../skills/backstop/SKILL.md", import.meta.url)

/** Loads a skill markdown file from disk and resolves it to a plugin skill. */
export async function loadBundledSkill(skillUrl: URL = DEFAULT_SKILL_URL): Promise<LoadedSkill> {
  const filePath = fileURLToPath(skillUrl)
  const markdown = await readFile(filePath, "utf8")
  const parsed = parseSkillMarkdown(markdown)

  return {
    id: parsed.name,
    name: parsed.name,
    description: parsed.description,
    path: filePath,
    content: parsed.content,
  }
}

/** Converts a loaded skill into the schema expected by the plugin runtime. */
export function toPluginSkillInfo(loaded: LoadedSkill, autoinvoke: boolean): Skill.Info {
  return {
    id: Skill.ID.make(loaded.id),
    name: Skill.Name.make(loaded.name),
    description: loaded.description,
    autoinvoke,
    path: Skill.Info.fields.path.make(loaded.path),
    content: loaded.content,
  }
}
