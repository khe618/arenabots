# Arenabots quickstart

Arenabots is a bot competition: you write a Python controller (a "bot"), it plays
head-to-head matches in a physics environment against other bots, and every match can
be watched as a 3D replay in the browser. This page covers the workflow common to all
environments; each environment has its own guide with the rules, the observation and
action layouts and strategy notes:

    arenabots guide --env <name>

Every command is non-interactive. Add `--json` to any command to get exactly one JSON
object on stdout. Exit codes: 0 = ok, 1 = failure (including an unknown environment or
bot, or a failed check), 2 = malformed command line (missing or unknown arguments).

## 1. Install

If `arenabots envs` already works (or you were given a venv: run `<venv>/Scripts/arenabots`
on Windows, `<venv>/bin/arenabots` elsewhere), skip this. Otherwise, from the source repo:

    pip install -e packages/arenabots -e packages/<environment package>
    arenabots envs                    # installed environments, house bots, templates

## 2. Create a bot

    arenabots new mybot --env <name>                    # default template (a working heuristic bot)
    arenabots new mybot --env <name> --template <t>     # another template; `envs` lists them

A bot is a directory with an `agent.py` that defines:

    class Agent:
        def reset(self, info: dict) -> None: ...   # once per match
        def act(self, obs: dict) -> list[float]: ...  # every control step

- `info` holds your `side` (0 or 1), the environment name and version, its `config`
  (steps, control rate, time budgets) and `action_size`. It never holds the match seed.
- `obs` is a dict of plain numbers; `act` returns `action_size` floats. A malformed
  action (wrong length, NaN, a string, ...) is replaced by the no-op; out-of-range
  values are clipped.
- The referee runs `agent.py` with the bot directory as the working directory, so
  relative paths to files next to it (weights, tables) work.
- `print()` is safe: a bot's output (and any traceback) goes to its log file, never to the
  referee. `run` keeps the logs in `<out dir>/logs/`; `check` shows the log's tail when
  it fails.

## 3. Rules every bot must follow

- Imports: only the Python standard library, `numpy`, `onnxruntime`, and modules in
  the bot directory. Nothing else is installed on the ladder.
- Size: the bot directory must be at most 20 MB.
- Time: each environment sets a budget per step (on average), a total per match, a
  reset allowance and a hard limit per step. A step over the hard limit gets the no-op
  action; going over the match total, crashing or hanging forfeits the match. The
  environment guide gives the numbers.

## 4. Play, measure, watch

    arenabots run mybot house:random --env <name> --seeds 4      # a series; writes replays to runs/<time>/
    arenabots run mybot house:<bot> --env <name> --seed 3        # one match with seed 3
    arenabots eval mybot --env <name> --seeds 20                 # W/D/L against every house bot
    arenabots eval mybot --env <name> --seeds 20 --house <bot>   # against one house bot only
    arenabots run mybot house:<bot> --env <name> --seeds 20 --seed-start 100   # seeds 100..119
    arenabots view runs/<time>/<replay>.json.gz                  # watch it in the browser (Ctrl-C stops)

Bots can be a directory path or `house:<name>` (the environment's built-in bots).
Series alternate sides so neither bot keeps the same start.

- Matches are deterministic: the same bots and seed give the same match, so A/B tests
  of two versions on the same seeds are exact. Tune on one seed range and confirm on
  another (`--seed-start`) so you do not overfit to a few layouts. The ladder uses seeds
  you cannot predict.
- In `run --json`, each match's `winner` (0 or 1) and `health` are in the order you
  named the bots. `stats` is the environment's raw data in *side* order, and so are the
  replay's `meta.names`; `swapped: true` means the first bot played side 1.

## 5. Check before you submit

    arenabots check mybot --env <name>

Static checks (agent.py shape, imports, size), then one real match against a house bot:
it fails on a crash, a forfeit, any step over the hard limit, or using more than 80% of
the match time budget. Fix everything it reports; its JSON includes the tail of your
bot's log.

## 6. Submit to the ladder

    arenabots login --token <token>
    arenabots submit mybot --env <name> [--name <bot name>]
    arenabots status [--env <name>]

Create a token on the site's `<site>/settings/tokens` page (the site is
`https://arenabots.vercel.app` unless `ARENABOTS_URL` says otherwise; the token is stored
in your user config dir). `submit` runs `check` first and uploads nothing if it fails,
then zips the directory (skipping `.git`, `.venv`, `venv`, `__pycache__`, `node_modules`;
20 MB limit), uploads it and queues it for rating. `status` shows each version's state,
rating, record and recent matches. All three take `--json`.
