"""Collect one-second VM and Stoke samples on stoke-load. No request values or response bodies."""
import argparse
import http.client
import json
import platform
import time
from pathlib import Path


def system():
    # Guest ticks are already included in user and nice. Steal is time the
    # hypervisor withheld from this VM, distinct from CPU work in the guest.
    cpu = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    mem = {line.split(":")[0]: int(line.split()[1]) for line in
           Path("/proc/meminfo").read_text().splitlines() if line.startswith(("MemAvailable:", "SwapFree:"))}
    return {"ticks": cpu, "availableMiB": mem["MemAvailable"] // 1024, "swapFreeMiB": mem["SwapFree"] // 1024}


def sample():
    row = {"at": time.time(), **system()}
    connection = http.client.HTTPConnection("127.0.0.1", 8799, timeout=2)
    start = time.monotonic()
    try:
        connection.request("GET", "/ops/stats?routes")
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError()
        data = json.load(response)
        for name in ("since", "hapi", "requests", "memoryMB", "routes", "readCache", "searches"):
            row[name] = data[name]
    except (ValueError, KeyError, OSError, http.client.HTTPException) as error:
        row["error"] = type(error).__name__
    finally:
        row["probeMs"] = round((time.monotonic() - start) * 1000, 1)
        connection.close()
    return row


def report(rows):
    good = [row for row in rows if "error" not in row]
    if len(good) < 2:
        raise SystemExit("Need at least two valid samples")
    if len({row["since"] for row in good}) != 1:
        raise SystemExit("Stoke restarted during measurement. Split the run.")
    a, b = good[0], good[-1]
    ticks = [y-x for x,y in zip(a["ticks"], b["ticks"])]
    total = sum(ticks)
    if total <= 0 or min(ticks) < 0:
        raise SystemExit("Invalid CPU sample range")
    def diff(field, key):
        return b[field][key] - a[field][key]
    routes = []
    for name, data in b["routes"].items():
        old = a["routes"].get(name, {})
        delta = {k: data[k] - old.get(k,0) for k in ("n","ms","hapiCalls","hapiMs","hits","misses","coalesced")}
        if delta["n"]:
            routes.append({"route": name, **delta, "meanMs": round(delta["ms"]/delta["n"],1)})
    return dict(start=a["at"], end=b["at"], seconds=round(b["at"]-a["at"],1),
                probes=len(rows), failures=len(rows)-len(good),
                busyPct=round(100*(total-sum(ticks[i] for i in (3,4,7)))/total,1),
                ioWaitPct=round(100*ticks[4]/total,1), stealPct=round(100*ticks[7]/total,1),
                minAvailableMiB=min(r["availableMiB"] for r in rows),
                peakBunRSS=max(r["memoryMB"]["rss"] for r in good),
                hapiCalls=diff("hapi","calls"), hapiMs=diff("hapi","ms"),
                requests={k:v["n"]-a["requests"][k]["n"] for k,v in b["requests"].items()},
                routes=sorted(routes, key=lambda r:-r["ms"]))


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--seconds", type=int, default=120)
    p.add_argument("--report", type=Path)
    p.add_argument("--start", type=float, default=0)
    p.add_argument("--end", type=float, default=float("inf"))
    args = p.parse_args()
    if args.report:
        rows = [json.loads(line) for line in args.report.read_text().splitlines()]
        print(json.dumps(report([r for r in rows if args.start <= r["at"] <= args.end]), indent=2))
    else:
        if platform.node().split(".")[0] != "stoke-load" or not 1 <= args.seconds <= 3600:
            p.error("Run on stoke-load for 1 to 3600 seconds")
        end = time.monotonic() + args.seconds
        while True:
            start = time.monotonic()
            print(json.dumps(sample(), separators=(",",":")), flush=True)
            if start >= end:
                break
            time.sleep(max(0, min(start+1,end)-time.monotonic()))
