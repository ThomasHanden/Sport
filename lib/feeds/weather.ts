/** Kickoff weather for outdoor NFL games from Open-Meteo (CC-BY-4.0, no key). */
import { fixed } from "../format";
import { FetchError, jsonBody, type Source } from "../http";
import { DAY, HOUR, now, parseIso } from "../time";
import { feedStatus, type FeedStatus, type Game } from "./base";

const URL = "https://api.open-meteo.com/v1/forecast", NAME = "Kickoff weather (Open-Meteo)", USE = "Wind effect on scoring";

export interface Weather {
  /** Miles per hour. */
  wind: number;
  gust: number;
  /** Fahrenheit. */
  temp: number;
  /** Percent. */
  rain_chance: number;
}

/** Average of the three hours from kickoff. */
export async function kickoffWeather(client: Source, game: Game): Promise<{ weather: Weather | null; status: FeedStatus | null }> {
  const roof = String(game.extra.roof ?? "");
  if (game.league !== "NFL" || roof === "dome" || roof === "closed") return { weather: null, status: null };
  const missing = (why: string, url = "") => ({ weather: null, status: feedStatus(NAME, false, why, { url, used_for: USE }) });
  if (game.neutral || game.home.lat === null) return missing("Neutral-site game: no stadium location on file");
  if (game.start - now() > 15 * DAY) return missing("Kickoff is too far ahead for a forecast");
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  try {
    const got = await client.getJson(URL, {
      params: {
        latitude: game.home.lat, longitude: game.home.lon, timezone: "UTC", hourly: "temperature_2m,precipitation,precipitation_probability,wind_speed_10m,wind_gusts_10m",
        temperature_unit: "fahrenheit", wind_speed_unit: "mph", precipitation_unit: "inch", start_date: day(game.start), end_date: day(game.start + DAY),
      },
      maxAge: 1800,
    });
    const hourly: Record<string, (number | null)[]> & { time: string[] } = jsonBody(got).hourly;
    if (!hourly) return missing("Unexpected response", URL);
    const start = Math.floor(game.start / HOUR) * HOUR;
    const pick = hourly.time.flatMap((t, i) => { const at = parseIso(t)!; return at >= start && at < start + 3 * HOUR ? [i] : []; });
    if (!pick.length) return missing("No forecast for the kickoff hours", URL);
    const of = (k: string) => pick.map((i) => hourly[k][i] ?? 0), mean = (k: string) => of(k).reduce((a, b) => a + b, 0) / pick.length;
    const weather = { wind: mean("wind_speed_10m"), gust: Math.max(...of("wind_gusts_10m")), temp: mean("temperature_2m"), rain_chance: Math.max(...of("precipitation_probability")) };
    let detail = `${fixed(weather.temp, 0)}°F, wind ${fixed(weather.wind, 0)} mph (gusts ${fixed(weather.gust, 0)}), ${fixed(weather.rain_chance, 0)}% chance of rain`;
    if (roof && roof !== "outdoors" && roof !== "open") detail += "; roof status not announced";
    return { weather, status: feedStatus(NAME, true, detail, { url: got.url, fetched_at: got.fetchedAt, used_for: USE }) };
  } catch (err) {
    if (err instanceof FetchError) return missing(err.reason, URL);
    throw err;
  }
}
