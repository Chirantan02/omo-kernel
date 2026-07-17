/**
 * Kernel — Lock-Aware Scheduler
 *
 * Intercepts delegation requests and checks the kernel lock table
 * to prevent parallel agents from editing the same symbols/files.
 *
 * Usage:
 *   const kernel = createKernel()
 *   const result = checkDelegation(kernel, prompt)
 *   if (result.blocked) {
 *     return result.message  // tell Sisyphus to wait or re-target
 *   }
 */

import type { KernelApi } from "./types"

const FILE_PATH_REGEX = /[\w/.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|svelte|vue|rs|go|py|rb|java|kt)/g

const KNOWN_SOURCE_DIRS = /^src\/|^packages\/|^app\/|^lib\/|^components\/|^utils\/|^hooks\/|^services\/|^routes\//

export interface LockCheckResult {
  /** Whether the delegation is blocked due to locks */
  blocked: boolean
  /** Symbols that are currently locked (if any) */
  lockedSymbols: Array<{
    name: string
    file: string
    heldBy: string
  }>
  /** Human-readable message for the orchestrator */
  message: string
  /** Extracted file paths from the prompt */
  detectedFiles: string[]
}

/**
 * Parse a task prompt/description to extract likely file paths.
 * Uses simple regex — not AST-level, but sufficient for lock checking.
 */
export function extractFilePaths(text: string): string[] {
  const matches = text.match(FILE_PATH_REGEX)
  if (!matches) return []

  // Filter to paths that look like source files
  return [...new Set(matches.filter((p) => KNOWN_SOURCE_DIRS.test(p) || p.startsWith("/")))]
}

/**
 * Check whether a delegation should be blocked due to existing locks.
 *
 * 1. Extract file paths from the prompt/description
 * 2. Look up symbols in those files
 * 3. Check if any of those symbols are locked by another agent
 * 4. If locked, return a blocking message
 */
export function checkDelegation(
  kernel: KernelApi,
  prompt: string,
  description: string,
  requestingAgent: string
): LockCheckResult {
  const combined = `${description} ${prompt}`
  const detectedFiles = extractFilePaths(combined)

  if (detectedFiles.length === 0) {
    return {
      blocked: false,
      lockedSymbols: [],
      message: "",
      detectedFiles: [],
    }
  }

  const lockedSymbols: LockCheckResult["lockedSymbols"] = []

  for (const filePath of detectedFiles) {
    const symbols = kernel.symbols.getByFile(filePath)
    for (const sym of symbols) {
      const lock = kernel.locks.isLocked(sym.id)
      if (lock && lock.agent_id !== requestingAgent) {
        lockedSymbols.push({
          name: sym.name,
          file: filePath,
          heldBy: lock.agent_id,
        })
      }
    }
  }

  if (lockedSymbols.length > 0) {
    const symbolList = lockedSymbols
      .map((s) => `  - \`${s.name}\` in \`${s.file}\` (held by \`${s.heldBy}\`)`)
      .join("\n")

    return {
      blocked: true,
      lockedSymbols,
      detectedFiles,
      message: `[KERNEL] Cannot delegate — target symbols are locked by another agent:

${symbolList}

Suggested actions:
1. **Wait**: Retry the delegation after the holding agent completes.
2. **Re-target**: Choose a different module or file that is not locked.
3. **Override**: If you know the holding agent is stalled, use \`kernel.locks.releaseAll("${lockedSymbols[0].heldBy}")\` to force-unlock.`,
    }
  }

  return {
    blocked: false,
    lockedSymbols: [],
    message: "",
    detectedFiles,
  }
}
