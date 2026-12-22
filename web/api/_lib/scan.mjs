/**
 * Live drift scan of a public GitHub repository.
 *
 * Fetches the repository tree and instruction files through GitHub's public
 * REST API, materializes them in a temporary directory, and runs Brief
 * Keeper's own checker (parseInstructionClaims, compareClaimsWithRepo,
 * isCommandSafe) from ./checker.mjs, the single checker
 * implementation, which src/checker.mjs re-exports (verified by test/web-api.test.mjs). Documented commands are
 * classified but never executed on the server.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { INSTRUCTION_FILES, compareClaimsWithRepo, isCommandSafe, parseInstructionClaims } from "./checker.mjs";
import { ApiError, REF_PATTERN, REPO_PATTERN, githubFetch, rateLimitError } from "./http.mjs";

const API = "https://api.github.com";
const MAX_TREE_ENTRIES = 20_000;

function checkGithub(result, repo) {
  if (result.rateLimited) throw rateLimitError(result);
  if (result.status === 404) {
    throw new ApiError(404, "repo_not_found", "Repository \"" + repo + "\" was not found on GitHub, or it is private. Only public repositories can be scanned.");
  }
  if (!result.ok) {
    throw new ApiError(502, "github_error", "GitHub returned HTTP " + result.status + " while reading " + repo + ".");
  }
  return result;
}

async function fetchRootFile(repo, ref, path) {
  const url = API + "/repos/" + repo + "/contents/" + encodeURIComponent(path) + "?ref=" + encodeURIComponent(ref);
  const result = await githubFetch(url);
  if (result.status === 404) return null;
  checkGithub(result, repo);
  const body = result.json;
  if (!body || Array.isArray(body) || typeof body.content !== "string") return null;
  return Buffer.from(body.content, body.encoding === "base64" ? "base64" : "utf8").toString("utf8");
}

function safeJoin(root, relPath) {
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(root + sep)) return null;
  return target;
}

/** Writes the repository tree (as empty placeholders) into a temp directory. */
function materializeTree(root, entries) {
  let files = 0;
  for (const entry of entries.slice(0, MAX_TREE_ENTRIES)) {
    if (typeof entry?.path !== "string") continue;
    const target = safeJoin(root, entry.path);
    if (target === null || target === root) continue;
    if (entry.type === "tree") {
      mkdirSync(target, { recursive: true });
    } else if (entry.type === "blob" || entry.type === "commit") {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "");
      files += 1;
    }
  }
  return files;
}

function writeRootFile(root, name, content) {
  if (content === null) return;
  writeFileSync(join(root, name), content);
}

/**
 * Scans a public repository for instruction-file drift.
 * @param {string} repo "owner/repo"
 * @param {string | undefined} ref optional branch, tag or commit
 */
export async function scanRepository(repo, ref) {
  if (typeof repo !== "string" || !REPO_PATTERN.test(repo) || repo.split("/").some((p) => p === "." || p === "..")) {
    throw new ApiError(400, "invalid_repo", "Expected repo in the form \"owner/repo\" using only letters, digits, \"_\", \".\" and \"-\".");
  }
  if (ref !== undefined && ref !== null && ref !== "" && (typeof ref !== "string" || !REF_PATTERN.test(ref) || ref.includes(".."))) {
    throw new ApiError(400, "invalid_ref", "ref must be a branch, tag or commit name.");
  }

  const meta = checkGithub(await githubFetch(API + "/repos/" + repo), repo);
  const defaultBranch = meta.json?.default_branch ?? "main";
  const fullName = meta.json?.full_name ?? repo;
  const useRef = ref ? ref : defaultBranch;

  const treeResult = await githubFetch(API + "/repos/" + repo + "/git/trees/" + encodeURIComponent(useRef) + "?recursive=1");
  if (treeResult.status === 404 || treeResult.status === 409) {
    if (treeResult.status === 409) {
      return emptyRepoResult(fullName, defaultBranch, useRef);
    }
    throw new ApiError(404, "ref_not_found", "Ref \"" + useRef + "\" was not found in " + fullName + ".");
  }
  checkGithub(treeResult, repo);
  const entries = Array.isArray(treeResult.json?.tree) ? treeResult.json.tree : [];
  const truncated = treeResult.json?.truncated === true;
  const rootNames = new Set(entries.filter((e) => typeof e?.path === "string" && !e.path.includes("/")).map((e) => e.path));

  const wanted = [...INSTRUCTION_FILES, "package.json", ".nvmrc", ".node-version"].filter((name) => rootNames.has(name));
  const contents = {};
  await Promise.all(
    wanted.map(async (name) => {
      contents[name] = await fetchRootFile(repo, useRef, name);
    }),
  );

  const root = mkdtempSync(join(tmpdir(), "bk-scan-"));
  try {
    const fileCount = materializeTree(root, entries);
    for (const name of wanted) writeRootFile(root, name, contents[name]);

    let packageJson = null;
    if (typeof contents["package.json"] === "string") {
      try {
        packageJson = JSON.parse(contents["package.json"]);
      } catch {
        packageJson = null;
      }
    }

    const instructionFilesFound = [];
    const findings = [];
    const commandSources = new Map();
    const claimsByFile = {};
    for (const name of INSTRUCTION_FILES) {
      if (typeof contents[name] !== "string") continue;
      instructionFilesFound.push(name);
      const claims = parseInstructionClaims(contents[name], name);
      claimsByFile[name] = {
        commands: claims.commands,
        npmScripts: claims.npmScripts,
        paths: claims.paths,
        nodeVersion: claims.nodeVersion,
        packageManager: claims.packageManager,
      };
      for (const command of claims.commands) {
        if (!commandSources.has(command)) commandSources.set(command, []);
        commandSources.get(command).push(name);
      }
      for (const finding of compareClaimsWithRepo(root, claims, name)) {
        const { id, ...rest } = finding;
        findings.push({ id: id.slice(0, 12), ...rest });
      }
    }

    const commands = [...commandSources.entries()].map(([command, files]) => {
      const verdict = isCommandSafe(command);
      return {
        command,
        classification: verdict.safe ? "safe_allowlisted" : "skipped_unsafe",
        safe: verdict.safe,
        reason: verdict.reason,
        documentedIn: files,
      };
    });

    const byCategory = {};
    for (const f of findings) byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;

    return {
      ok: true,
      repo: fullName,
      repoUrl: "https://github.com/" + fullName,
      defaultBranch,
      ref: useRef,
      instructionFilesFound,
      message:
        instructionFilesFound.length === 0
          ? "No instruction files (" + INSTRUCTION_FILES.join(", ") + ") were found at the root of " + fullName + " on " + useRef + ", so there is nothing to check."
          : null,
      repository: {
        filesInTree: fileCount,
        treeTruncated: truncated,
        hasPackageJson: rootNames.has("package.json"),
        packageJsonParsed: packageJson !== null,
        scripts: packageJson && typeof packageJson.scripts === "object" && packageJson.scripts !== null ? Object.keys(packageJson.scripts) : [],
        enginesNode: typeof packageJson?.engines?.node === "string" ? packageJson.engines.node : null,
        lockfiles: ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"].filter((n) => rootNames.has(n)),
      },
      claimsByFile,
      summary: {
        totalFindings: findings.length,
        byCategory,
        documentedCommands: commands.length,
        safeAllowlisted: commands.filter((c) => c.safe).length,
        skippedUnsafe: commands.filter((c) => !c.safe).length,
      },
      findings,
      commands,
      commandsExecuted: false,
      engine: "Brief Keeper checker (src/checker.mjs: parseInstructionClaims, compareClaimsWithRepo, isCommandSafe)",
      scannedAt: new Date().toISOString(),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function emptyRepoResult(repo, defaultBranch, ref) {
  return {
    ok: true,
    repo,
    repoUrl: "https://github.com/" + repo,
    defaultBranch,
    ref,
    instructionFilesFound: [],
    message: repo + " is empty, so there are no instruction files to check.",
    repository: { filesInTree: 0, treeTruncated: false, hasPackageJson: false, packageJsonParsed: false, scripts: [], enginesNode: null, lockfiles: [] },
    claimsByFile: {},
    summary: { totalFindings: 0, byCategory: {}, documentedCommands: 0, safeAllowlisted: 0, skippedUnsafe: 0 },
    findings: [],
    commands: [],
    commandsExecuted: false,
    engine: "Brief Keeper checker (src/checker.mjs: parseInstructionClaims, compareClaimsWithRepo, isCommandSafe)",
    scannedAt: new Date().toISOString(),
  };
}
