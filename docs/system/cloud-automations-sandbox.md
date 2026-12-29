# Cloud automations: the sandbox and its budget

Where a command automation runs when it runs in the person's own cloud
([self-hosted-cloud.md](self-hosted-cloud.md)), and what it may spend. No model
is involved: the machine runs the program, the same way the Mac does
(`orchestrator/command-run.ts`), and hands back what it printed.

**Off.** Nothing here runs, and `deploy` builds nothing for it, until the host's
features list `AUTOMATIONS_FEATURE` (`cloud/automation/types.ts`). No release
lists it yet.

## The machine

One Sprite per automation, `<stack>-ws-a-<id>`, forked from the release's
automation template (`<stack>-ws-tpl-…-auto`). It is not a workspace:

| It has | It does not have |
| --- | --- |
| The bundle's source and state files, for one run | A repo, project keys or env files |
| `python3`, `node`, the Vercel CLI at the Mac's version | A model CLI, a sign-in, MCP servers |
| An `osascript` stand-in | GitHub, a shared Connector |
| Placeholders and CA variables for the run | A service, a URL anyone can use, a key |

- **Its own names.** The pool, the workspaces' token and their limits see
  `<stack>-ws-w-` only. Lock and `destroy` cover every `<stack>-` Sprite, so they
  cover these. Spend limits and the URL audit cover workspaces and automations
  (`isRunSprite`).
- **Its own label**, `<stack>-ws-auto`, and never the stack's. Shared Connectors
  admit by label (§21.23). The host refuses to run on a Sprite that carries any
  other.
- **Its own token**: `<stack>-ws-a-` with `read exec fs start stop destroy
  update`, a child of the stack root, so Lock's revoke ends it. It cannot create
  or fork; the fork token does that, and names the template.
- **A new template** for each release or Vercel CLI version. A Sprite made from
  another template or checkpoint is destroyed and forked again. The host records
  both: checkpoint ids are counted per Sprite, so two releases' are both `v1`.
- **`deploy` never depends on it.** If the automation template or token cannot be
  made, `deploy` says so and finishes the workspaces; automations do not run
  until a later deploy succeeds.

## A firing

`AutomationSandboxes.run(bundle, env)` (`cloud/host/host-automation-run.ts`):

1. Refuse when the feature is off, the host is locked or not serving, the same
   automation is running, or a budget says no.
2. Fork or reuse the Sprite, hold it awake, write the request to `/dev/shm`.
3. Start `/app/dist/automation-run.js` as root, **detached**, its output in a
   memory folder of root's (`host/automation-exec.ts`), and look for it with
   short execs. The platform kills a command after 10 minutes at most and
   refuses a longer `timeout_ms`; a firing can take longer. The machine ends the
   run at its own limit. The host looks only while the run may go on, since an
   exec wakes a stopped Sprite.
4. In the machine, the runner removes the request, then:
   - ends anything an earlier run left, and fences the run user off the platform:
     `sprite.internal`, the 6PN, private and metadata addresses, and every port
     the platform listens on, under any of this machine's own addresses (all of
     `127.0.0.0/8`, `::1`, the mapped forms). The machine's nameservers are the
     exception. The control socket is closed to all but root. It fails closed;
   - mounts fresh `tmpfs` over the Mac's home folder, `/tmp`, `/var/tmp`,
     `/run/lock`, `/dev/shm` and its own work folder, and takes "anyone may
     write" off whatever else on disk has it. So the run can leave nothing for
     the next one, and nothing it writes reaches the disk;
   - lays the files out at **the same absolute paths**, so `~` means the same.
     Source files are root's and read-only, in sticky folders: the run can add a
     file beside them, not change or rename them. State files belong to the run
     user and keep their modification times (one before 1970 reads as 1970);
   - runs the command as `sideboard-run` with no new privileges, with the Mac's
     two attempts and state put back after a crash. Processes are ended after
     each attempt.
5. Stop the Sprite **cold**, whatever happened. A cleanup that fails does not
   lose the result. An automation deleted while its first Sprite was being made
   has it destroyed, and a minute's sweep stops any Sprite running with no run.

The result (`AutomationRunResult`):

- **quiet**: exit 0, one `OK` line and no notification.
- **counted**: the last attempt exited 0. The caller then applies what the host
  refused during the run (`withRefusals`), which also uncounts it.
- **state**: the named state files, from a counted run only. 5 MB together. A
  state file that is a link, a pipe or not the run's own is not read, and the
  run says so. State is data: a code extension or a `#!` line is refused, going
  into the machine and coming out (`stateFileProblem`).
- **notifications**: each call of the `osascript` stand-in, so a script that
  raises a notification after saving what it saw still reports it. They are
  untrusted text.

The host runs none of the script and rebuilds the result field by field.

Limits: 10 minutes an attempt, 23 minutes a run, 256 KB of output kept per
attempt, 20 notifications, 64 files, 5 MB of sources.

## Its own budget

`cloud/host/pool-automation.ts`. $20 a month (`[limits]
max_automation_monthly_cents` in `stack.toml`), from the usage of automation
Sprites and their template, deleted ones included.

- A Needs you card, which pushes once, at 80% and at 100%. At 100% running
  automations stop and none starts until the month turns or the limit is raised.
- Each automation's Sprite also has the per-Sprite limit.
- Neither side stops the other: the workspaces' sum leaves automation Sprites
  out (`workspaceCents`), and they are not in `max_running`, `max_machines` or
  the machine-hours.
- A usage reading that cannot be trusted starts no automation.

## For the slices that use it

- **Keys and the proxy.** `RunOptions.prepare` is called once the Sprite runs
  and before the exec, to pin it for the host link; what it returns is called
  before the stop. In the machine, `SandboxSidecar` (`runInSandbox`,
  `automationMain`) stands up beside the run and may add to its variables. The
  Sprite also needs a link grant for its label; the workspaces' grant does not
  cover it.
- **Pause, delete, revoke.** `stop(id, reason)` and `destroy(id)`.
- **Turning it on.** `shippedHostFeatures()` lists the feature, and
  `parseFeatures` (`cloud/channel.ts`) must keep it: features are signed, so a
  client that drops the field cannot verify the host.

## Checks

- `cloud/e2e/automation-e2e.test.ts` (in `scripts/cloud-sec/e2e.sh`): the
  template script, the runner and the machine in Linux containers.
- In process: `cloud/automation/sandbox.test.ts`,
  `cloud/workspace/automation-run.test.ts`,
  `cloud/host/host-automation-run.test.ts`,
  `cloud/cli/deploy-automations.test.ts`.

## Only a real Sprite can show

- The template script on the real image: `apt`, `npm`, where its `node` is, and
  that no model CLI survives there.
- **That a detached process outlives the exec that started it** and runs on under
  the keep-awake lease. The docs imply it; if it does not, every firing ends "did
  not finish in time" or "the machine restarted".
- That a later exec sees the `tmpfs` mounts the runner and the start made, and
  the `/dev/shm` file the files API wrote.
- The fence against the platform as it is: `sprite.internal`'s port, its
  listeners, its nameserver, the control socket, the 6PN.
- What else on its disk anyone may write to, and how long looking takes on a
  disk served over the network.
- That a cold stop leaves no memory, and that exec returns a result with 5 MB of
  state.
- How late usage rows are, so how far past a budget a run can go.
- The Vercel CLI with placeholders and the proxy's certificate (with the keys
  slice).
- How long a firing takes and costs.

## Not the same as the Mac

- The command's folder must be in the home folder.
- The time zone is UTC unless the automation's variables set `TZ`.
- Paths are case-sensitive.
- A program that is missing exits 127 rather than "did not start".
