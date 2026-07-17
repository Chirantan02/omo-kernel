export * as GrepTool from "./grep"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Option, Schema } from "effect"
import path from "path"
import { makeLocationNode } from "../effect/app-node"
import { FileSystem } from "../filesystem"
import { FSUtil } from "../fs-util"
import { Flag } from "../flag/flag"
import { Location } from "../location"
import { PermissionV2 } from "../permission"
import { Ripgrep } from "../ripgrep"
import { RelativePath } from "../schema"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"
import { VfsDatabase } from "../kernel/db"
import type { Interface as VfsDbInterface } from "../kernel/db"

export const name = "grep"

export const Input = Schema.Struct({
  pattern: FileSystem.GrepInput.fields.pattern.annotate({
    description: "Regex pattern to search for in file contents",
  }),
  path: RelativePath.pipe(Schema.optional).annotate({
    description: "Relative directory to search. Defaults to the active Location.",
  }),
  include: FileSystem.GrepInput.fields.include.annotate({
    description: 'File glob to include in the search (for example, "*.js" or "*.{ts,tsx}")',
  }),
  limit: FileSystem.GrepInput.fields.limit.annotate({
    description: "Maximum matches to return",
  }),
})

export const Output = Schema.Array(FileSystem.Match)
type ModelOutput = typeof Output.Encoded

/** Format raw search matches into the familiar concise model output. */
export const toModelOutput = (output: ModelOutput) => {
  const lines = output.length === 0 ? ["No files found"] : [`Found ${output.length} matches`]
  let current = ""
  for (const match of output) {
    if (current !== match.entry.path) {
      if (current) lines.push("")
      current = match.entry.path
      lines.push(`${match.entry.path}:`)
    }
    lines.push(`  Line ${match.line}: ${match.text}`)
  }
  return lines.join("\n")
}

/** Grep leaf that defaults its filesystem root to the active Location. */
const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const fs = yield* FSUtil.Service
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const permission = yield* PermissionV2.Service

    yield* tools
      .register({
        [name]: Tool.make({
          description:
            "Search file contents by regular expression within the active Location or an absolute managed tool-output file. Use a path to narrow the search, include to filter files by glob, and limit to bound the match count. Returns concise file resources, line numbers, and bounded line previews.",
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [
            {
              type: "text",
              text: toModelOutput(
                output.map((match) => ({
                  ...match,
                  entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) },
                })),
              ),
            },
          ],
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: name,
                resources: [input.pattern],
                save: ["*"],
                metadata: {
                  root: ".",
                  path: input.path,
                  include: input.include,
                  limit: input.limit,
                },
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
              })
              const target = path.resolve(location.directory, input.path ?? ".")
              const info = yield* fs.stat(target).pipe(Effect.catch(() => Effect.succeed(undefined)))

              if (Flag.OPENCODE_VFS_ENABLED) {
                const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
                if (Option.isSome(dbOpt)) {
                  const db = dbOpt.value as VfsDbInterface
                  const likePattern = `%${input.pattern}%`
                  const pathFilter = input.path ? `${input.path}%` : "%"
                  const includeFilter = input.include ? input.include.replaceAll("*", "%") : "%"
                  const limit = input.limit ?? 200

                  const rows = yield* db.run(
                    `SELECT vf.path, vf.content_text
                     FROM virtual_files vf
                     WHERE vf.content_text IS NOT NULL
                       AND vf.is_binary = 0
                       AND vf.content_text LIKE ?
                       AND vf.path LIKE ?
                       AND vf.path LIKE ?
                     LIMIT ?`,
                    [likePattern, pathFilter, includeFilter, limit],
                  )

                  const matches: Array<typeof FileSystem.Match.Type> = []
                  let regex: RegExp | undefined
                  try { regex = new RegExp(input.pattern, "gmi") } catch {}
                  const resultSet = rows as Array<Record<string, unknown>>

                  for (const row of resultSet) {
                    const text = row.content_text as string
                    if (!text) continue
                    const lines = text.split("\n")
                    for (let i = 0; i < lines.length; i++) {
                      const lineText = lines[i]
                      const matchPos = regex ? lineText.search(regex) : lineText.toLowerCase().indexOf(input.pattern.toLowerCase())
                      if (matchPos === -1) continue
                      const relative = row.path as string
                      matches.push(
                        FileSystem.Match.make({
                          entry: FileSystem.Entry.make({
                            path: RelativePath.make(relative),
                            type: "file",
                          }),
                          line: i + 1,
                          offset: 0,
                          text: lineText.length > 2000 ? lineText.slice(0, 2000) + "..." : lineText,
                          submatches: [{
                            text: lineText.slice(matchPos, matchPos + input.pattern.length),
                            start: matchPos,
                            end: matchPos + input.pattern.length,
                          }],
                        }),
                      )
                      if (matches.length >= limit) break
                    }
                    if (matches.length >= limit) break
                  }

                  return matches
                }
              }

              // Standard ripgrep path
              return yield* ripgrep
                .grep({
                  cwd: info?.type === "Directory" ? target : path.dirname(target),
                  pattern: input.pattern,
                  file: info?.type === "File" ? path.basename(target) : undefined,
                  include: input.include,
                  limit: input.limit ?? Number.MAX_SAFE_INTEGER,
                })
                .pipe(
                  Effect.map((result) =>
                    result.map((match) =>
                      FileSystem.Match.make({
                        ...match,
                        entry: FileSystem.Entry.make({
                          ...match.entry,
                          path: RelativePath.make(
                            path.relative(
                              location.directory,
                              path.resolve(
                                info?.type === "Directory" ? target : path.dirname(target),
                                match.entry.path,
                              ),
                            ),
                          ),
                        }),
                      }),
                    ),
                  ),
                )
            }).pipe(Effect.mapError(() => new ToolFailure({ message: `Unable to grep for ${input.pattern}` }))),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/grep",
  layer,
  deps: [ToolRegistry.node, FSUtil.node, Ripgrep.node, Location.node, PermissionV2.node, VfsDatabase.node],
})
