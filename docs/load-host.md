# Isolated Stoke load target

`scripts/load-host.sh` deploys the committed server and frontend to the existing **stoke-load.exe.xyz** test VM. It binds a separate Bun service to 127.0.0.1:8799. The VM's previous service on port 8000 stays in place. Both use the same load-test HAPI FHIR on 127.0.0.1:8080 and its local PostgreSQL database. A write through one proxy is visible to the other after caches refresh. Use one proxy for each run and record which one.

The first workspace baseline used commit `1fb23de`. The VM had 2 vCPUs, 3.8 GiB RAM, no swap and approximately 3.2 GiB of free disk. HAPI counted 55,985 Tasks, 2,396 Compositions, 2,462 Practitioners, 38 Groups and 142 Questionnaires before testing. The existing data comes from earlier load rounds, including generated activity. This differs from a fresh seven-space workspace seed. Check data-dependent routes against this target before timing them.

## Deployment

From the development worktree on a Linux machine with Bun, Git, SSH and rsync, run these commands separately as needed. Coordinate restarts with the load driver.

```sh
scripts/load-host.sh check
scripts/load-host.sh deploy
scripts/load-host.sh status
```

`check` installs from the lockfile and builds both entry points in local scratch space. `deploy` repeats the check, transfers only runtime code and dependencies, then starts the service. It uses committed HEAD, independent of pending edits. To stage in advance, then run or roll back to that build, specify the same commit for both commands.

```sh
STOKE_LOAD_COMMIT=1fb23de scripts/load-host.sh stage
STOKE_LOAD_COMMIT=1fb23de scripts/load-host.sh start
```

The deployment uses a transient user unit called `stoke-workspace-load.service`. Restart with `start` after a VM reboot. `scripts/load-host.sh stop` stops only the workspace test proxy. The active revision is in `~/stoke-workspace-load/current/BUILD` on the VM. Staged releases remain available under `~/stoke-workspace-load/releases`. The script reuses unchanged files via hard links. If startup fails, check the unit journal on the test host before retrying.

```sh
ssh stoke-load.exe.xyz 'journalctl --user -u stoke-workspace-load.service -n 30 --no-pager'
```

The server uses production bundling and demo sign-in, its own VM-local session secret, and no outbound subscription hooks or binary sweeper. Deployment never copies a local database or authentication file. It does not apply HAPI configuration changes or reload seed data.

## Connectivity

For a local smoke check, use a free loopback port and an SSH tunnel. Use the load driver's tunnel when it is already running. Record the network path with throughput and latency results.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18799:127.0.0.1:8799 stoke-load.exe.xyz
```

In a second terminal, check the shell, agent guide, application metrics and FHIR proxy.

```sh
for path in / /llms.txt /ops/stats '/fhir/Task?_summary=count'; do
  curl --max-time 10 -fsS -o /dev/null -w '%{http_code} %{time_total}\n' "http://127.0.0.1:18799$path"
done
```

Use the private tunnel for load runs. The public host's existing port 8000 serves the previous application. Do not follow redirects to external systems or log resource bodies.
