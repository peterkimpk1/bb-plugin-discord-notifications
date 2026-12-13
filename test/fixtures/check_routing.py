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


# Claude Code and Codex keep main's floor rule: an effort the registry does not order is below any
# floor. On every other provider such a name passes. With no floor, any effort does. The same rule
# as passesFloor in src/intake/seat-rules.ts.
FIRST_PROVIDERS = {"claude-code", "codex"}


def _rank(reg, effort):
    order = reg["effortOrder"]
    return order.index(effort) if effort in order else -1


def floor_for(reg, work=None):
    """The lowest effort the registry allows for a kind of work, or None when it sets none."""
    return reg.get("effortFloorByWork", {}).get(work) or reg.get("effortFloor")


def below_floor(reg, provider, effort, work=None):
    """Whether an effort is below the floor. None, a seat at its model default, never is."""
    floor = floor_for(reg, work)
    if effort is None or floor is None:
        return False
    if not effort:
        return True
    if _rank(reg, effort) < 0:
        return provider in FIRST_PROVIDERS
    return _rank(reg, effort) < _rank(reg, floor)


def seat_effort(seat):
    """A seat's effort, or None for a seat at its model default (effortMode)."""
    return None if seat.get("effortMode") == "model-default" else seat.get("effort")


def default_effort(reg, seat, work):
    return reg.get("effortByWork", {}).get(work) or seat_effort(reg["seats"][seat])


def _work_provider(reg, work):
    """The provider whose rule a per-work effort follows: Claude Code's or Codex's when any seat of the work is on one."""
    seats = reg.get("seats", {})
    providers = [seats[n]["provider"] for n in reg.get("work", {}).get(work, []) if n in seats]
    return next((p for p in providers if p in FIRST_PROVIDERS), providers[0] if providers else "claude-code")


def _at_effort(effort):
    return "the model default" if effort is None else f"effort {effort}"


def validate_registry(reg):
    """Return the reasons the registry itself is not usable."""
    floors = [reg.get("effortFloor")] + list(reg.get("effortFloorByWork", {}).values())
    bad = next((f for f in floors if f is not None and _rank(reg, f) < 0), None)
    if bad is not None:
        return [f"effort floor {bad} is not in effortOrder"]
    out = []
    seats = reg.get("seats", {})
    for name, seat in seats.items():
        provider, effort = seat.get("provider"), seat_effort(seat)
        if effort is None and provider in FIRST_PROVIDERS:
            out.append(f"seat {name}: effortMode model-default is only for a provider other than Claude Code and Codex")
        if below_floor(reg, provider, effort):
            out.append(f"seat {name}: effort {effort} is below {reg.get('effortFloor')}")
        if seat.get("pool") not in reg.get("pools", {}):
            out.append(f"seat {name}: unknown pool {seat.get('pool')}")
        sub = seat.get("subagents")
        if sub and provider == "codex":
            out.append(f"seat {name}: a Codex seat cannot run subagents")
        if sub and below_floor(reg, provider, sub.get("effort")):
            out.append(f"seat {name}: subagent effort {sub.get('effort')} is below {reg.get('effortFloor')}")
        cover = seat.get("coverWhenPoolLow")
        if cover and cover not in seats:
            out.append(f"seat {name}: cover seat {cover} does not exist")
    for work, names in reg.get("work", {}).items():
        out += [f"work {work}: seat {n} does not exist" for n in names if n not in seats]
    for work, effort in reg.get("effortByWork", {}).items():
        if work not in reg.get("work", {}):
            out.append(f"effortByWork {work}: work does not exist")
        if below_floor(reg, _work_provider(reg, work), effort, work):
            out.append(f"effortByWork {work}: effort {effort} is below {floor_for(reg, work)}")
    for work in reg.get("effortFloorByWork", {}):
        if work not in reg.get("work", {}):
            out.append(f"effortFloorByWork {work}: work does not exist")
    for work, name in reg.get("escalation", {}).get("afterRepeatP1Rounds", {}).items():
        if name not in seats:
            out.append(f"escalation {work}: seat {name} does not exist")
    return out


def check_dispatch(reg, seat, work, model, effort, subagents=False, cover=False):
    """Return the reasons one dispatch is refused. An empty list admits it.

    On a provider other than Claude Code and Codex the only effort admitted is the one the seat runs
    at for the work: the Seats page checked that one against the model's efforts.
    """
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
    runs = default_effort(reg, seat, work)
    if entry["provider"] not in FIRST_PROVIDERS and effort != runs:
        out.append(f"seat {seat} runs at {_at_effort(runs)} for {work} work; {_at_effort(effort)} is not one the Seats page saved for {entry['model']}")
    elif below_floor(reg, entry["provider"], effort, work):
        out.append(f"effort {effort} is below {floor_for(reg, work)}")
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
        # A roster rule names no provider: main's rule, where an unordered name is below the floor.
        if below_floor(reg, "claude-code", rule.get("reasoning")):
            out.append(f"roster rule {label}: effort {rule.get('reasoning')} is below {reg.get('effortFloor')}")
    return out


def check_live(reg, list_models):
    """Return the seats bb cannot launch. list_models(provider) returns bb's model list."""
    out, cache = [], {}
    for name, seat in reg["seats"].items():
        wanted = [(seat["model"], seat_effort(seat))]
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
            # A seat at its model default names no effort for bb to list.
            if effort is not None and effort not in efforts:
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
