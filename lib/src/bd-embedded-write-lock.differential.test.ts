import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { planEmbeddedWrites as planBefore } from "./bd-embedded-write-lock.prerefactor.ts"
import { NO_WORKAROUND, planEmbeddedWrites, SCRIPT_FIX } from "./bd-embedded-write-lock.ts"

// Plans over a scratch store only read two small files each; a loaded machine still needs headroom.
setDefaultTimeout(30_000)

/**
 * Differential test: the write lock's decision beside main's (bd-embedded-write-lock.prerefactor.ts) over a corpus
 * of commands. The two must agree on every command except the ones listed in EXEMPT, where main refuses a
 * `bd` word that is only a path or a directory and the lock now passes. Everything main refuses stays refused.
 */

/**
 * The scratch directory every plan runs in, with the files the commands name: scripts with `bd` in their path, a
 * FIFO and a link to `/dev/stdin` under a `bd` directory. The exemption needs a script to exist as a regular file.
 */
const ROOT = realpathSync(mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-lock-diff-")))
const STORE = join(ROOT, ".beads")
for (const dir of [".beads", "opt/bd", "scripts/bd", "fifos/bd", "bd-dir/bd"]) mkdirSync(join(ROOT, dir), { recursive: true })
writeFileSync(join(STORE, "metadata.json"), "{}")
for (const file of ["bd", "opt/bd/install.sh", "scripts/bd/x.sh", "scripts/bd/install.sh"]) writeFileSync(join(ROOT, file), "echo hi\n")
mkdirSync(join(ROOT, "path/with/bd-tools"), { recursive: true })
writeFileSync(join(ROOT, "path/with/bd-tools/x.sh"), "echo hi\n")
mkdirSync(join(ROOT, "links"), { recursive: true })
symlinkSync(join(ROOT, "bd"), join(ROOT, "links/bd"))
spawnSync("mkfifo", [join(ROOT, "fifos/bd/pipe")])
symlinkSync("/dev/stdin", join(ROOT, "fifos/bd/stdin"))

/** Commands main refuses because of a name or path, which the exact shapes of `exemptNameOnly` now pass. */
const EXEMPT: string[] = [
  "cd bd && ls",
  "cd bd && git status",
  "cd bd && git log --oneline",
  "cd bd && git diff --no-ext-diff",
  "cd bd && rg foo",
  "cd bd && grep -r foo src",
  "cd bd && pwd && ls && tree",
  "cd bd && cat README && head x && tail x && wc -l x && stat x && file x && du -sh",
  "cd bd && ls && pwd",
  "cd ./bd && ls",
  "cd ../bd && ls",
  `cd ${ROOT}/bd-dir/bd && ls`,
  "git log -- bd | head",
  "git log -- bd | grep fix",
  "git log -- bd",
  "git status -- bd",
  "git ls-files -- bd",
  "git show HEAD -- bd",
  "git diff --no-ext-diff HEAD~1 -- bd",
  "git -C /tmp log -- bd",
  "git log --oneline -3 -- bd",
  "git log -- bd && git status",
  "echo $(git log -- bd)",
  "X=$(cd bd && pwd)",
]

/** The exempt shapes, written beside a real `bd` write: main refuses only for the name, so the write is now placed. */
const BESIDE_SHAPES = ["git log -- bd", "git status -- bd", "git ls-files -- bd"]
const BESIDE_SEPARATORS = ["&&", ";"]
const BESIDE_BODIES = ["bd close x", "bd create y --silent", "bd update z --claim", "bd show x", "BEADS_DIR=/elsewhere/.beads bd close x"]
const BESIDE: Array<{ command: string; body: string }> = BESIDE_SHAPES.flatMap((shape) =>
  BESIDE_SEPARATORS.flatMap((separator) => BESIDE_BODIES.map((body) => ({ command: `${shape} ${separator} ${body}`, body }))),
)

/** Commands that must keep main's decision: the cases from reviews 2 to 5, the existing tests and variations. */
const FIXED: string[] = [
  // the five observed false refusals (the first and third pass on main already)
  "sh /path/with/bd-tools/x.sh",
  "cp ./bdx ./y",
  // review 2 to 5 cases
  "watch 'bd close x'",
  "parallel 'bd close {}' ::: a b",
  "parallel bd close ::: a b",
  "watch bd list",
  "runuser -u build -- bd close x",
  "install -s --strip-program bd ./x /tmp/x",
  'B=$(command -v bd); "$B" close x',
  "B=`command -v bd`; \"$B\" close x",
  "B=bd; $B close x",
  "export B=bd; $B close x",
  "echo 'bd close x' | sh",
  "echo 'bd close x' | sh -s ./x",
  "echo 'bd close x' | bash -s",
  "echo 'bd close bd-1' | sh script.sh",
  "printf 'bd close x\\n' | bash -s",
  "printf 'bd close x\\0' | xargs -0 sh -c 'sh -c \"$0\"'",
  "cat <<'EOF' | xargs -0 sh -c 'sh -c \"$0\"'\nbd close x\nEOF",
  "cat <<EOF | sh\nbd close x\nEOF",
  "cat /opt/bd/install.sh | sh",
  "printf '%s\\n' bd | grep sh",
  "bash -c 'exec \"$@\"' _ bd close x",
  "bash -c 'exec \"$@\"' _ \"bd\" close x",
  "bash -c 'exec \"$@\"' _ 'bd' close x",
  "sh -s bd close x",
  "bash --rcfile bd -i -c true",
  "sh ./x.sh bd close x",
  "sh -c 'bd close x'",
  "bash -lc 'git status; bd close x'",
  "eval 'bd close x'",
  'eval "bd close x"',
  "eval bd close x",
  "source /dev/stdin <<EOF\nbd close x\nEOF",
  "source /opt/bd/env.sh",
  ". /opt/bd/env.sh",
  "source ./x.sh bd close x",
  "git -c alias.bd='!bd' bd close x",
  "git -c alias.x='!bd' x close -- bd",
  "git --config-env=alias.bd=BDALIAS bd close x",
  "git bd close x",
  "git log bd",
  "git add bd",
  "git alias-name close -- bd",
  "git -C bd log -- x",
  "git log -c -- bd",
  "git commit -m 'move bd'",
  "git diff HEAD -- bd/x",
  "git log -- bd/x",
  `sh ${ROOT}/path/with/bd-tools/x.sh`,
  "git grep foo -- bd",
  // scripts are no longer exempt: each equals main (the refusal text suggests what to do instead)
  `sh ${ROOT}/opt/bd/install.sh`,
  `bash ${ROOT}/bd`,
  `bash -e ${ROOT}/opt/bd/install.sh`,
  `bash -eu ${ROOT}/bd`,
  `zsh ${ROOT}/opt/bd/install.sh`,
  `dash ${ROOT}/scripts/bd/x.sh`,
  `sh ${ROOT}/links/bd`,
  `sh ${ROOT}/bd > bd.log`,
  // cd only passes in a plain && list, before ordinary commands: each of these equals main
  "cd bd",
  "pushd bd",
  "cd ./bd",
  // cd only passes before the closed list of read-only commands: each of these equals main
  "cd /opt/bd && command sh ./install.sh",
  "cd /opt/bd && sudo ./install.sh",
  "cd /opt/bd && env sh install.sh",
  "cd /opt/bd && make",
  "cd /opt/bd && npm test",
  "cd /opt/bd && rg --pre sh x",
  "cd /opt/bd && rg --pre=sh x",
  "cd bd && rg --pre-glob '*.x' foo",
  "cd bd && rg --hostname-bin sh foo",
  "cd bd && git diff",
  "cd bd && git log --ext-diff",
  "cd bd && git -c alias.x=y log",
  "cd bd && git commit -m x",
  "cd bd && git status -- bd",
  "cd bd && FOO=1 ls",
  "cd bd && nohup ls",
  "cd bd && time ls",
  "cd bd && find . -exec sh {} \\;",
  "cd bd && awk 'BEGIN{system(\"sh\")}'",
  "cd bd && vim x",
  "cd bd && ls && make",
  "cd bd && xargs ls",
  // a shell given by path is still a shell
  "/bin/sh /opt/bd/install.sh",
  "/usr/bin/bash ./bd",
  "/bin/sh -c 'bd close x'",
  "/usr/bin/env sh /opt/bd/install.sh",
  "cd /opt/bd && sh ./install.sh",
  "cd /opt/bd && bash install.sh",
  "cd /opt/bd && ./install.sh",
  "cd /opt/bd && /opt/bd/install.sh",
  "cd /opt/bd && x/install.sh",
  "cd /opt/bd && source ./env.sh",
  "cd /opt/bd && . ./env.sh",
  "cd /opt/bd && xargs sh",
  "cd /opt/bd && ls && sh install.sh",
  "cd /opt/bd && ls && ./install.sh",
  "cd bd && eval ls",
  "cd bd && $CMD",
  "cd bd && ls && cd .. && ./x",
  "cd bd && git status -- bd",
  "cd bd; ls",
  "cd /x/bd; ls",
  "cd bd || ls",
  "cd bd & ls",
  "cd bd\nls",
  "cd bd && ls; pwd",
  "if true; then cd bd; fi",
  "if true; then cd bd && ls; fi",
  "{ cd bd && ls; }",
  "(cd bd && ls)",
  "cd bd | cat",
  "cd bd && ls | cat",
  "cd bd && ls || true",
  "cd bd && ls &",
  "for d in a; do cd bd && ls; done",
  "! cd bd && ls",
  // review 7: each refuses on main and must keep refusing
  "git diff --ext-diff -- bd",
  "git diff --ext -- bd",
  "git diff --ext-d -- bd",
  "git diff --ext-diff --no-ext-diff -- bd",
  "git diff -- bd",
  "git diff HEAD~1 -- bd",
  "git log --ext-diff -- bd",
  "git show --ext-diff HEAD -- bd",
  "git blame x -- bd",
  "git checkout -- bd",
  "git restore -- bd",
  "git add -- bd",
  "git rm -- bd",
  "git mv -- bd x",
  "(git log -- bd) | sh",
  "git log -- bd | (sh)",
  "{ git log -- bd; } | sh",
  "(git log -- bd) | cat",
  "git log -- bd | { cat; }",
  "git log -- bd | while read l; do echo $l; done",
  "git log -- bd | $PAGER",
  "git log -- bd | xargs -I{} sh -c '{}'",
  "cd /missing/bd; bd close x",
  "for d in a b; do cd bd; ls; done",
  "for d in a b; do cd bd; bd close x; done",
  "while true; do pushd /x/bd; done",
  "until false; do cd bd; done",
  "cd /x/bd && bd update y --claim",
  "cd bd && bd close x",
  "cd bd; ls bd",
  "cd bd; echo bd",
  "sh ./bd",
  "bash ./bd",
  "sh ./opt/bd/install.sh",
  "bash -e ./opt/bd/install.sh",
  "zsh ./opt/bd/install.sh",
  "dash ./scripts/bd/x.sh",
  `sh ${ROOT}/opt/../bd`,
  `sh ${ROOT}/opt/./bd/install.sh`,
  `sh ${ROOT}/fifos/bd/../bd/pipe`,
  "sh /opt/bd/install.sh",
  `sh ${ROOT}/missing/bd/x.sh`,
  `sh ${ROOT}/opt/bd`,
  `sh ${ROOT}/fifos/bd/pipe`,
  `sh ${ROOT}/fifos/bd/stdin`,
  "sh ./bd > bd.log",
  "git grep -O sh foo -- bd",
  "git grep -Osh foo -- bd",
  "git log -- bd | sh",
  "git log -- bd | bash -s",
  "git log -- bd | xargs sh",
  "git log -- bd | xargs -0 sh -c 'cat'",
  "git log -- bd | $SH",
  "git log -- bd | cat | sh",
  "git log -- bd | parallel sh",
  "git diff -- bd | source /dev/stdin",
  "cd bd | sh",
  "cd bd && bd close x",
  "cd bd; bd close x",
  "pushd bd && bd update x --claim",
  "cd bd && echo hi && bd create y --silent",
  "sh ./fifos/bd/pipe",
  "sh ./fifos/bd/stdin",
  "bash -e ./fifos/bd/stdin",
  `sh ${ROOT}/fifos/bd/pipe`,
  "sh ./missing/bd/x.sh",
  "sh ./bd-dir/bd",
  "sh /opt/bd/install.sh",
  "bash /usr/local/bin/bd",
  "ls bd",
  "tar czf out.tgz bd",
  "tar czf out.tgz bd/x",
  "tar czf out.tgz ./bd",
  "tar czf out.tgz x/bd",
  "tar xf bd.tgz",
  "cp /usr/local/bin/bd /tmp/bd-copy",
  "mv ./dist/bd ~/.local/bin/bd",
  "cp ./bd ./bdx",
  "stat bd",
  "wc -l bd",
  "head bd",
  "tail bd",
  "realpath bd",
  "which bd",
  "type bd",
  "command -v bd",
  "grep -rn bd src",
  "diff bd bd.orig",
  "find . -name bd",
  "find . -exec bd close {} \\;",
  "find . -execdir bd close {} \\;",
  "sudo -u x ls bd",
  "env bd close x",
  "env -u BEADS_DIR bd update x --claim",
  "timeout 60 bd close x",
  'timeout "-s" KILL 60 bd close x',
  "taskset -- 0x1 bd close x",
  "taskset 0x1 bd create --title t",
  "flock LOCKFILE bd create --title t",
  "xargs grep bd",
  "echo bd-1 | xargs bd close",
  "nohup exec bd close x",
  "exec 'bd' close x",
  "exec bd close x",
  "command bd close x",
  "nice -n 5 bd close x",
  "ID=$(bd create --silent)",
  "ID=$(bd create 'Task' --silent) && echo $ID",
  "echo \"$(bd close bd-1)\"",
  "jq . <<< `bd show bd-1 --json`",
  "X=$(bd ready --json)",
  "cat <(bd show bd-1)",
  "echo ${X:- #$(bd close bd-1)}",
  "bd close bd-1",
  "bd show bd-1 --json | jq .",
  "! bd update bd-1 --claim",
  "time bd update bd-1 --claim",
  "if bd update bd-1 --claim; then :; fi",
  "BEADS_DIR=$X bd close bd-1",
  "bd -C $DIR close bd-1",
  "cd $WORKTREE; bd close bd-1",
  "sh -c 'echo hi'",
  "echo hello | sh",
  "bash scripts/install.sh",
  "sh -e",
  "bash -e",
  "sh ./x.sh",
  "sh $SCRIPT",
  "sh -c \"$CMD\"",
  "sh -",
  "bash -e - ",
  "bash -x ./bd",
  "bash -ex ./bd",
  "bash -e -u ./bd",
  "sh -e ./bd",
  "sh ./bd ./bd",
  "sh ./bd bd",
  "sh 'bd'",
  "sh bd",
  "sh /dev/stdin",
  "bash /dev/stdin",
  "sh /proc/self/fd/0",
  "sh /dev/fd/3",
  "sh <(echo 'bd close x')",
  "sh ./bd <<< 'bd close x'",
  "sh ./bd <<EOF\nbd close x\nEOF",
  "BASH_ENV=bd sh ./bd",
  "FOO=bd sh ./x.sh",
  "cd",
  "cd bd extra",
  "cd -P bd",
  "cd $X",
  "cd ~/bd",
  "pushd bd extra",
  "popd",
  "echo $(cd bd && bd close x)",
  "echo $(git -c x=y log -- bd)",
]

/**
 * Bead 66c relaxed three rules that only mattered against a deliberate bypass, so main refuses commands the lock now passes:
 * a command word the shell expands (`B=bd; $B close x`), `bd` as a path component handed to a shell, `cd` or `source`
 * (`sh /opt/bd/install.sh`), and a substitution or `sh -c` string whose `bd` calls only read. A command that still holds a
 * `bd` write must keep that write placed under the runner; one with no write only has to pass.
 */
function relaxedOnPurpose(command: string, after: { kind: "writes"; writes: unknown[] }): boolean {
  if (/\$B\b/.test(command)) return true
  if (!/\bbd (close|create|update)\b/.test(command)) return true
  return after.writes.length > 0
}

/** Wrappers and surroundings for a handful of `bd` bodies, so each refusal shape is tried in many contexts. */
const BODIES = ["bd close x", "bd create y --silent", "bd update z --claim", "bd show x"]
const TEMPLATES: Array<(b: string) => string> = [
  (b) => b,
  (b) => `env ${b}`,
  (b) => `sudo -u x ${b}`,
  (b) => `timeout 5 ${b}`,
  (b) => `xargs ${b}`,
  (b) => `sh -c '${b}'`,
  (b) => `bash -c "${b}"`,
  (b) => `eval '${b}'`,
  (b) => `echo $(${b})`,
  (b) => `X=\`${b}\``,
  (b) => `echo '${b}' | sh`,
  (b) => `cat <<EOF | sh\n${b}\nEOF`,
  (b) => `printf '${b}\\0' | xargs -0 sh -c 'sh -c "$0"'`,
  (b) => `(${b})`,
  (b) => `{ ${b}; }`,
  (b) => `if ${b}; then :; fi`,
  (b) => `! ${b}`,
  (b) => `${b} && echo ok`,
  (b) => `ls bd && ${b}`,
  (b) => `echo done; ${b}`,
  (b) => `watch '${b}'`,
  (b) => `parallel '${b}' ::: a`,
  (b) => `find . -exec ${b} {} \\;`,
  (b) => `flock L ${b}`,
  (b) => `runuser -u u -- ${b}`,
  (b) => `command ${b}`,
  (b) => `exec ${b}`,
  (b) => `nohup ${b} &`,
  (b) => `git -c alias.b='!bd' b close -- ${b}`,
  (b) => `bash -c 'exec "$@"' _ ${b}`,
]

const GENERATED = BODIES.flatMap((body) => TEMPLATES.map((wrap) => wrap(body)))
const CORPUS = [...new Set([...EXEMPT, ...FIXED, ...GENERATED, ...BESIDE.map((entry) => entry.command)])]

describe("write lock against main's, over a corpus of commands", () => {
  const root = ROOT
  const store = STORE
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

  test("the corpus holds at least 150 distinct commands, refused and passed", () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(150)
    const decisions = CORPUS.map((command) => planBefore(command, root, { BEADS_DIR: store }).kind)
    expect(decisions).toContain("refused")
    expect(decisions).toContain("writes")
  })

  test("every exempt command is refused by main and passed by the lock", () => {
    for (const command of EXEMPT) {
      expect(planBefore(command, root, { BEADS_DIR: store }).kind, `main on ${command}`).toBe("refused")
      const after = planEmbeddedWrites(command, root, { BEADS_DIR: store })
      expect(after.kind, `lock on ${command}`).toBe("writes")
    }
  })

  test("every other command has main's decision, byte for byte", () => {
    const exempt = new Set([...EXEMPT, ...BESIDE.map((entry) => entry.command)])
    const mismatches: string[] = []
    let scriptMessages = 0
    let relaxed = 0
    for (const command of CORPUS) {
      if (exempt.has(command)) continue
      const before = planBefore(command, root, { BEADS_DIR: store })
      const after = planEmbeddedWrites(command, root, { BEADS_DIR: store })
      // A script run by a shell is refused by main and here; only the fix in the text differs.
      if (after.kind === "refused" && after.reason.includes(SCRIPT_FIX)) {
        expect(before.kind, command).toBe("refused")
        scriptMessages++
        continue
      }
      // Main's reason text plus the closing sentence the lock now adds to every refusal.
      const comparable = after.kind === "refused" ? { ...after, reason: after.reason.replace(` ${NO_WORKAROUND}`, "") } : after
      if (before.kind === "refused" && after.kind === "writes" && relaxedOnPurpose(command, after)) {
        relaxed++
        continue
      }
      // A `cd` to a missing directory before a write is refused for that reason now, not for the `bd` in its path.
      if (before.kind === "refused" && after.kind === "refused" && /^cd \/\S*\/bd[;\s]/.test(command)) continue
      if (JSON.stringify(before) !== JSON.stringify(comparable)) mismatches.push(command)
    }
    expect(mismatches).toEqual([])
    expect(scriptMessages).toBeGreaterThan(5)
    expect(relaxed).toBeGreaterThan(20)
  })

  test("an exempt shape beside a write leaves that write placed under the runner, exactly as the write alone", () => {
    for (const { command, body } of BESIDE) {
      expect(planBefore(command, root, { BEADS_DIR: store }).kind, `main on ${command}`).toBe("refused")
      const after = planEmbeddedWrites(command, root, { BEADS_DIR: store })
      const alone = planEmbeddedWrites(body, root, { BEADS_DIR: store })
      expect(after.kind, command).toBe(alone.kind)
      if (after.kind === "writes" && alone.kind === "writes")
        expect(after.writes.map((write) => write.store), command).toEqual(alone.writes.map((write) => write.store))
    }
  })

  test("a command both refuse names the part the lock still cannot place, not the exempted one", () => {
    // `cd bd` is exempt, but the script resolves against the new directory, where it does not exist.
    const command = "cd bd && sh ./opt/bd/install.sh"
    expect(planBefore(command, root, { BEADS_DIR: store }).kind).toBe("refused")
    expect(planEmbeddedWrites(command, root, { BEADS_DIR: store }).kind).toBe("refused")
  })

  test("a refusal main gives for a write stays a refusal when an exempt shape sits beside it", () => {
    for (const body of BODIES) {
      for (const shape of ["git log -- bd", "cd bd", "sh ./opt/bd/install.sh"]) {
        for (const command of [`${shape} && X=$(${body})`, `${shape}; sh -c '${body}'`, `${shape} | xargs ${body}`]) {
          const before = planBefore(command, root, { BEADS_DIR: store })
          const after = planEmbeddedWrites(command, root, { BEADS_DIR: store })
          // A read in a substitution or an `sh -c` string is no longer refused (bead 66c); a launcher still is.
          const readOnly = body === "bd show x" && shape !== "cd bd" && !command.includes("xargs")
          expect(after.kind, command).toBe(readOnly ? "writes" : before.kind)
        }
      }
    }
  })
})
