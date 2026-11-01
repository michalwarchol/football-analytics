# Statistical models

Phase 3 estimates pre-match probabilities. It does not place bets, rank fixtures by expected value, or treat a probability as a certain outcome.

The code lives in `services/ml/src/football_analytics_ml/models`. Training and scoring use the point-in-time table from Phase 2. They do not read the target match's shots, xG, or result as features, and they do not call a provider API.

## Shared prediction

Every model implements `fit`, `predict`, parameter export, and parameter import. `predict` does not read the row it is scoring as a training outcome. Artifacts are JSON. Loading rebuilds the model from those parameters. Pickle payloads are rejected.

A prediction carries:

| Field | Meaning |
| --- | --- |
| `probabilities.homeWin`, `draw`, `awayWin` | Finite values in `[0, 1]` that sum to 1 |
| `expectedGoals` | Present for score models. Computed from the normalized score distribution |
| `markets` | Over/under 2.5 and both teams to score, computed from that same distribution |
| `predictionCutoff` | The dataset cutoff, `kickoff_time - 24 hours` by default |

An invalid probability raises `InvalidPredictionError`. A null required input raises `MissingFeatureError`. Nulls are not stored as zero.

Model names and versions are `historical_baseline`, `elo_baseline`, `poisson`, and `dixon_coles`, each at version `1.0.0`.

## Information available at prediction time

The default cutoff is 24 hours before kickoff. Finished-match goals are treated as knowable at `kickoff_time + result_availability_delay_hours`. The dataset default for that delay is 3 hours. This is a modeling assumption, not a verified publication time. `MatchStatistics` have no publication timestamp and are not required by these four models. Bookmaker prices are not inputs. Later-season totals are not inputs. Two matches that share an availability instant do not update one another.

Elo ratings in the dataset were built with that rule. If a training configuration changes the Elo K-factor or the Elo home-advantage constant, ratings are replayed with `EloEngine` for that configuration. The replay uses the same assumed delay. The default configuration does not tune those rating parameters. It uses the dataset column `elo_difference`, whose K-factor is 20 and whose home-advantage constant is 100. Those defaults were not selected on the validation or test block.

## Historical baseline

For each competition, with training counts `n_H`, `n_D`, `n_A` and smoothing `alpha`:

```text
P(class) = (n_class + alpha) / (n_H + n_D + n_A + 3 alpha)
```

`alpha` is chosen from the training/validation grid. A competition absent from training uses the pooled training frequencies with the same prior. No match after the training block enters the counts.

## Elo probabilities

The single feature is the pre-match venue-neutral Elo difference, `home_elo - away_elo`. Home advantage is not added to that difference. A multinomial logistic regression maps it to three probabilities:

```text
P(class k) = softmax(intercept_k + coefficient_k * elo_difference)
```

The intercept is the log-odds at equal ratings, so it is the home-advantage baseline. The three classes are one softmax. The model does not subtract two binary probabilities to invent a draw. L2 strength is `C` in scikit-learn and is chosen on validation only. The fit is per competition, so leagues do not share a draw rate. A null `elo_difference` is an error.

## Poisson goals

For home team `i` and away team `j`:

```text
log(lambda_home) = intercept + home_advantage + attack_i + defense_j
log(lambda_away) = intercept + attack_j + defense_i
```

Goals are independent Poisson random variables given those rates. Attack and defense are penalized by `(regularization / 2) * sum(attack^2 + defense^2)`. The penalty shrinks poorly observed teams toward the league average and identifies the otherwise free level of attack and defense. A team that never appears in training, including a newly promoted team, keeps attack 0 and defense 0.

Optional time decay multiplies a match by `exp(-xi * age_in_years)`, measured back from the latest training kickoff. `xi = 0` weighs every match equally. `xi` and the penalty are chosen on validation only.

Parameters are maximum likelihood estimates from L-BFGS-B with an analytic gradient. A failed optimization raises `OptimizationError` and is not replaced with a silent fallback.

## Dixon–Coles

Dixon and Coles (1997) multiply four low-score Poisson cells by `tau` and leave every other cell unchanged:

```text
tau(0, 0) = 1 - lambda_home * lambda_away * rho
tau(0, 1) = 1 + lambda_home * rho
tau(1, 0) = 1 + lambda_away * rho
tau(1, 1) = 1 - rho
tau(x, y) = 1 otherwise
```

`rho` is estimated from the training matches. The fit starts at the Poisson solution, estimates `rho` with the team strengths held fixed, then refines all parameters jointly. If the joint step fails and the two-step solution is a valid distribution, that two-step solution is kept and the optimizer message says so. A negative `tau` is rejected.

`tau` changes the total mass, so the reported distribution divides every cell by the closed-form total mass. The finite grid runs at least through 0–12 and is extended until the tail beyond the grid is under `1e-8`, or until it reaches 25 goals. Markets and 1X2 probabilities are sums over that normalized grid. They are not a second, unrelated model.

## What these models do not do

They do not use gradient-boosted trees, neural nets, betting-stake rules, or bookmaker odds. A lower log loss is evidence about probability quality only. It is not evidence that a betting rule would make money.
