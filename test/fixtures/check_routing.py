#!/usr/bin/env python3
"""Read-only check of the routing registry and of one dispatch against it.

  check_routing.py registry.json                      validate the registry
  check_routing.py registry.json --roster roster.json list roster rules the registry refuses
  check_routing.py registry.json --live               confirm bb can launch each seat
  check_routing.py registry.json --seat ui-author --work ui --model claude-opus-5-5 --effort max

Exits 1 and prints each refusal when anything is refused. Writes nothing.
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path


def _rank(reg, effort):
    order = reg["effortOrder"]
    return order.index(effort) if effort in order else -1


def below_floor(reg, effort):
    return _rank(reg, effort) < _rank(reg, reg["effortFloor"])


def validate_registry(reg):
    """Return the reasons the registry itself is not usable."""
    out = []
    if _rank(reg, reg.get("effortFloor")) < 0:
        return ["effortFloor is not in effortOrder"]
    seats = reg.get("seats", {})
    for name, seat in seats.items():
        if below_floor(reg, seat.get("effort")):
            out.append(f"seat {name}: effort {seat.get('effort')} is below {reg['effortFloor']}")
        if seat.get("pool") not in reg.get("pools", {}):
            out.append(f"seat {name}: unknown pool {seat.get('pool')}")
        sub = seat.get("subagents")
        if sub and seat.get("provider") == "codex":
            out.append(f"seat {name}: a Codex seat cannot run subagents")
        if sub and below_floor(reg, sub.get("effort")):
            out.append(f"seat {name}: subagent effort {sub.get('effort')} is below {reg['effortFloor']}")
        cover = seat.get("coverWhenPoolLow")
        if cover and cover not in seats:
            out.append(f"seat {name}: cover seat {cover} does not exist")
    for work, names in reg.get("work", {}).items():
        out += [f"work {work}: seat {n} does not exist" for n in names if n not in seats]
    for work, effort in reg.get("effortByWork", {}).items():
        if work not in reg.get("work", {}):
            out.append(f"effortByWork {work}: work does not exist")
        if below_floor(reg, effort):
            out.append(f"effortByWork {work}: effort {effort} is below {reg['effortFloor']}")
    for work, name in reg.get("escalation", {}).get("afterRepeatP1Rounds", {}).items():
        if name not in seats:
            out.append(f"escalation {work}: seat {name} does not exist")
    return out


def check_dispatch(reg, seat, work, model, effort, subagents=False, cover=False):
    """Return the reasons one dispatch is refused. An empty list admits it."""
    seats = reg["seats"]
    if seat not in seats:
        return [f"seat {seat} is not in the registry"]
    if work not in reg["work"]:
        return [f"work {work} is not in the registry"]
    out = []
    entry = seats[seat]
    allowed = list(reg["work"][work])
    if cover:
        allowed += [seats[n]["coverWhenPoolLow"] for n in allowed if seats[n].get("coverWhenPoolLow")]
    if seat not in allowed:
        out.append(f"seat {seat} does not take {work} work; it goes to {', '.join(reg['work'][work])}")
    if model != entry["model"]:
        out.append(f"model {model} is not the {seat} model ({entry['model']})")
    if below_floor(reg, effort):
        out.append(f"effort {effort} is below {reg['effortFloor']}")
    if subagents and not entry.get("subagents"):
        out.append(f"seat {seat} runs alone; it cannot be given subagents")
    return out


def check_roster(reg, roster):
    """Return the roster routing rules that the registry would refuse."""
    models = {s["model"] for s in reg["seats"].values()}
    out = []
    for rule in roster.get("routing", {}).get("rules", []):
        label = "/".join(rule.get("work", []))
        if rule.get("model") not in models:
            out.append(f"roster rule {label}: model {rule.get('model')} is not in the registry")
        if below_floor(reg, rule.get("reasoning")):
            out.append(f"roster rule {label}: effort {rule.get('reasoning')} is below {reg['effortFloor']}")
    return out


def check_live(reg, list_models):
    """Return the seats bb cannot launch. list_models(provider) returns bb's model list."""
    out, cache = [], {}
    for name, seat in reg["seats"].items():
        wanted = [(seat["model"], seat["effort"])]
        if seat.get("subagents"):
            wanted.append((seat["subagents"]["model"], seat["subagents"]["effort"]))
        provider = seat["provider"]
        if provider not in cache:
            cache[provider] = {m["id"]: m for m in list_models(provider)}
        for model, effort in wanted:
            found = cache[provider].get(model)
            if not found:
                out.append(f"seat {name}: bb does not list {provider}/{model}")
                continue
            efforts = {e.get("reasoningEffort") for e in found.get("supportedReasoningEfforts", [])}
            if effort not in efforts:
                out.append(f"seat {name}: {model} does not list effort {effort}")
    return out


def _bb_models(provider):
    done = subprocess.run(["bb", "provider", "models", provider, "--json"], capture_output=True, text=True, check=True)
    data = json.loads(done.stdout)
    return data if isinstance(data, list) else data.get("models", data.get("items", []))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("registry")
    parser.add_argument("--roster")
    parser.add_argument("--live", action="store_true")
    for flag in ("--seat", "--work", "--model", "--effort"):
        parser.add_argument(flag)
    parser.add_argument("--subagents", action="store_true")
    parser.add_argument("--cover", action="store_true", help="the seat's pool is low and its cover seat takes the work")
    args = parser.parse_args(argv)

    reg = json.loads(Path(args.registry).read_text())
    refusals = validate_registry(reg)
    if not refusals:
        dispatch = [args.seat, args.work, args.model, args.effort]
        if any(dispatch):
            if not all(dispatch):
                parser.error("a dispatch check needs --seat, --work, --model and --effort")
            refusals += check_dispatch(reg, *dispatch, subagents=args.subagents, cover=args.cover)
        if args.roster:
            refusals += check_roster(reg, json.loads(Path(args.roster).read_text()))
        if args.live:
            refusals += check_live(reg, _bb_models)
    for line in refusals:
        print("REFUSED:", line)
    if not refusals:
        print("ok")
    return 1 if refusals else 0


if __name__ == "__main__":
    sys.exit(main())
