# Sports betting research

Paste NFL or NBA matchups, press Scan, and see which bets on Kalshi and Polymarket look underpriced, why, and the highest price worth paying. The app only reads. It has no login and cannot place a bet.

## Run it

```
cd /Users/tommyhanden/Projects/Sport
.venv/bin/streamlit run app.py
```

On a new machine (Python 3.9 to 3.12), set it up first:

```
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

The first scan downloads about 90 MB of statistics. After that a scan of two games takes under a minute, most of it spent reading Kalshi's list of recent combos.

No credentials are needed. One is optional and worth having: `ODDS_API_KEY`, from [the-odds-api.com](https://the-odds-api.com). It adds sportsbook odds for player props and NBA games, the independent check that lets more bets qualify as a Buy. Set it in the environment before launching. It is never saved to disk.

## What the labels mean

| Label | Meaning |
|---|---|
| Buy | The low end of the model's range beats the full cost by your minimum edge, and something besides the model agrees. That is either sportsbook odds with the margin removed, or a market whose past picks beat Kalshi's prices. |
| Model lead | The low end beats the cost, but only the model says so. Research it before paying for it. |
| Set aside | A lead more than 20 points above its break-even chance. Past picks like these lost money in both leagues. |
| Pass | Costs too much. The card or table shows the price at which it would qualify. |
| Too thin | The price is good but too few contracts are on offer for your quantity. |
| Unpriced idea | A combination the model likes that nobody is publicly offering. It shows the highest price worth considering. |

To let the model decide alone, turn off "Need support besides the model" in the sidebar.

## How a pick is made

1. **Find the game.** Teams, league and start time come from the league schedule and are checked against the exchanges. Every line you enter ends as a scan, a choice between games, or a reason it was skipped.
2. **Forecast it.** Each game is simulated 64,000 times: team strength adjusted for opponent, home field, rest, pace, injuries and weather, then each player's opportunity (pass attempts and targets, or minutes and shots), then production. Exchange prices are never an input. The same data always gives the same forecast.
3. **Put a range on it.** The default is an 80% range. It combines uncertainty about team and player strength with how far this kind of forecast has missed on past games. If sportsbook odds exist, the low end can be no higher than their no-margin chance.
4. **Match contracts exactly.** Two prices are compared only if the line, period, overtime, tie and sit-out rules are the same. "20 or more" and "over 20" are different bets.
5. **Price your quantity.** The live order book is walked for the number of contracts you asked for, and exact fees and rounding are added. "Buy up to" is the highest price at which the low end still clears your minimum edge.
6. **Check parlays.** Legs from one game are read from the same simulated games, so a quarterback's yards and a receiver's yards share the same throws. Chances are multiplied only across different games. A quoted parlay is a Buy only if the legs' own prices also make it worth more than it costs.

Every scan saves its forecasts, quotes and picks to `data/sportscan.sqlite3` before the games start. "Grade finished games" on the Track record tab settles them.

## How good is it?

Checked on December 14, 2026. The Track record tab has the full tables.

- **The forecasts are well calibrated.** On games after the training period (207 NFL, 354 NBA), things given a 60 to 70% chance happened about 64% of the time.
- **The exchanges are slightly more accurate.** On past games, Kalshi's prices three hours before the start missed by less than the model did.
- **The model alone has not beaten the market.** Applying this app's price rule to past Kalshi prices, NFL picks won 43.7% and needed 43.5% to break even (780 picks). NBA picks won 55.6% and needed 57.3% (678 picks).

That last result is why a bet needs outside support to be called a Buy, and why many scans return "No qualifying bet". These are win rates, not returns: Kalshi's history does not say how many contracts were on offer.

## Where the data comes from

| Data | Source |
|---|---|
| Prices, order books, rules, settlements | Kalshi public API; Polymarket US public API; Polymarket International as an option |
| NFL statistics, injuries, rosters, sportsbook game lines | [nflverse](https://github.com/nflverse/nflverse-data), CC-BY-4.0 |
| NBA statistics, injuries, rosters | [SportsDataverse](https://github.com/sportsdataverse/sportsdataverse-data), CC-BY-4.0, compiled from ESPN |
| Kickoff weather | [Open-Meteo](https://open-meteo.com), CC-BY-4.0 |
| Sportsbook props and NBA odds (optional) | The Odds API, with your key |

The Sources tab under each matchup lists every file used, with its link and time. If a feed fails, the scan finishes without it and says so.

## Known limits

- **NBA injury news is a night old.** The free injury file is captured about 11 PM Eastern the evening before. Check starters yourself, then use Lineup changes to mark anyone out and rescan. The app points out regulars who have no props listed, which can be the first sign of news.
- **NBA has no free sportsbook odds**, so NBA bets stay leads unless you add a key.
- NFL routes run are estimated from snaps, because they are not published during the season.
- NBA coaching changes are not checked.
- Polymarket US shows combo prices only after sign-in, so only Kalshi parlays are priced. Kalshi lists a combo only once someone has built it.
- Polymarket International settles a player who sits out as a loss for Yes, so its props are never matched with the others.

## Commands

```
.venv/bin/python -m sportscan.cli scan "Steelers at Jaguars" "Wizards at Celtics Dec 16"
.venv/bin/python -m sportscan.cli grade
.venv/bin/python -m sportscan.cli calibrate          # rebuild the backtest and the price test
.venv/bin/python -m pytest -q
```

Rerun `calibrate` every few weeks so the forecast corrections and the price test include recent games. Kalshi keeps settled markets on its live service for about two months, and the app keeps its own copy of what it has read.

## If you or someone you know has a gambling problem

Call or text 1-800-GAMBLER (US).
