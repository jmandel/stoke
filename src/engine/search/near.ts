// FHIR R4 special search parameter `Location.near`
// Format: [latitude]|[longitude]|[distance]|[units] (WGS84 datum).
// - Default units when omitted: km (per FHIR R4 specification).
// - Default distance when omitted: 10 km (server discretion per FHIR R4).
// Uses exact spherical Haversine great-circle distance in standard PostgreSQL
// math (zero PostGIS/earthdistance extension dependencies).

import { SearchError } from "./traversal";

export const DEFAULT_NEAR_DISTANCE_KM = 10;

// Mean WGS84 Earth radius in kilometers (IUGG).
const EARTH_RADIUS_KM = 6371.0088;

const UNIT_TO_KM: ReadonlyMap<string, number> = new Map<string, number>([
  ["km", 1],
  ["m", 0.001],
  ["cm", 0.00001],
  ["[mi_us]", 1.6093472186944373],
  ["mi_us", 1.6093472186944373],
  ["[mi_i]", 1.609344],
  ["mi", 1.609344],
  ["[nmi_i]", 1.852],
  ["nmi", 1.852],
  ["[ft_i]", 0.0003048],
  ["ft", 0.0003048],
  ["[yd_i]", 0.0009144],
  ["yd", 0.0009144],
]);

const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

function parseFiniteDecimal(raw: string, label: string): number {
  if (!raw || !DECIMAL_RE.test(raw)) throw new SearchError(`Invalid Location.near ${label}`);
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new SearchError(`Invalid Location.near ${label}`);
  return n;
}

export type ParsedNear = {
  latitude: number;
  longitude: number;
  radiusKm: number;
};

export function parseNearParts(parts: readonly string[]): ParsedNear {
  if (parts.length < 2 || parts.length > 4)
    throw new SearchError("Location.near requires latitude|longitude[|distance[|units]]");
  const latitude = parseFiniteDecimal(parts[0], "latitude");
  const longitude = parseFiniteDecimal(parts[1], "longitude");
  if (latitude < -90 || latitude > 90)
    throw new SearchError("Location.near latitude must be between -90 and 90");
  if (longitude < -180 || longitude > 180)
    throw new SearchError("Location.near longitude must be between -180 and 180");

  if (parts.length === 2) {
    return { latitude, longitude, radiusKm: DEFAULT_NEAR_DISTANCE_KM };
  }
  const rawDist = parts[2];
  if (rawDist === "") {
    if (parts.length === 4 && parts[3] !== "")
      throw new SearchError("Location.near units require a distance");
    return { latitude, longitude, radiusKm: DEFAULT_NEAR_DISTANCE_KM };
  }
  const distance = parseFiniteDecimal(rawDist, "distance");
  if (distance < 0) throw new SearchError("Location.near distance must be non-negative");

  let factor = 1;
  if (parts.length === 4 && parts[3] !== "") {
    const unit = parts[3];
    const mapped = UNIT_TO_KM.get(unit);
    if (mapped === undefined)
      throw new SearchError("Unsupported Location.near distance unit: " + unit);
    factor = mapped;
  }
  const radiusKm = distance * factor;
  if (!Number.isFinite(radiusKm))
    throw new SearchError("Invalid Location.near distance");
  return { latitude, longitude, radiusKm };
}

export function compareNear(
  parts: readonly string[],
  field: string,
  bind: (v: string) => string,
  tAlias = "t"
): string {
  const { latitude, longitude, radiusKm } = parseNearParts(parts);
  const latSlot = `${bind(String(latitude))}::double precision`;
  const lonSlot = `${bind(String(longitude))}::double precision`;
  const radiusSlot = `${bind(String(radiusKm))}::double precision`;
  // Guard casts against PostgreSQL reordering predicates on the mixed-type term table.
  const coords = `(case when ${tAlias}.code=${field} and strpos(${tAlias}.value,',')>0 then ${tAlias}.value end)`;
  const rowLat = `split_part(${coords},',',1)::double precision`;
  const rowLon = `split_part(${coords},',',2)::double precision`;
  return `(${coords} is not null and (${EARTH_RADIUS_KM} * 2.0 * asin(least(1.0, sqrt(greatest(0.0,
    power(sin(radians((${rowLat} - ${latSlot}) / 2.0)), 2) +
    cos(radians(${latSlot})) * cos(radians(${rowLat})) *
    power(sin(radians((${rowLon} - ${lonSlot}) / 2.0)), 2)
  ))))) <= ${radiusSlot})`;
}
