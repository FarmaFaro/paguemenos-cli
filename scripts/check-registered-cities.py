"""Compare the retailer's directory with a Ministry of Health establishment register."""

import argparse
import csv
import gzip
import hashlib
import io
import json
import math
import re
import unicodedata
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path
from zipfile import ZipFile


def folded(value):
    text = unicodedata.normalize("NFKD", str(value).casefold())
    text = "".join(character for character in text if not unicodedata.combining(character))
    return " ".join(re.findall(r"[a-z0-9]+", text))


def municipal_key(city, state):
    return (folded(city), folded(state))


def street_key(address):
    # The two sources can give the same street with or without its type.
    return re.sub(r"^(?:r|rua|av|avenida|rod|rodovia|al|alameda|travessa|tv) ", "", folded(address))


def coordinates(latitude, longitude):
    try:
        lat, lon = float(latitude), float(longitude)
    except (ValueError, TypeError):
        return None
    if -90 <= lat <= 90 and -180 <= lon <= 180 and (lat, lon) != (0, 0):
        return math.radians(lat), math.radians(lon)
    return None


def metres(a, b):
    lat_delta, lon_delta = a[0] - b[0], a[1] - b[1]
    h = math.sin(lat_delta / 2) ** 2 + math.cos(a[0]) * math.cos(b[0]) * math.sin(lon_delta / 2) ** 2
    return 12_742_000 * math.asin(math.sqrt(min(1, h)))


def program_rows(path):
    ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    with ZipFile(path) as xlsx:
        strings = [
            "".join(text.text or "" for text in node.iter(ns + "t"))
            for node in ET.fromstring(xlsx.read("xl/sharedStrings.xml"))
        ]
        columns = {}
        for row in ET.fromstring(xlsx.read("xl/worksheets/sheet1.xml")).iter(ns + "row"):
            values = {}
            for cell in row.findall(ns + "c"):
                column = re.sub(r"[0-9]+$", "", cell.attrib["r"])
                raw = cell.findtext(ns + "v", "")
                values[column] = strings[int(raw)] if raw and cell.get("t") == "s" else raw
            if "CNPJ" in values.values():
                columns = {folded(value): key for key, value in values.items()}
                for name in ["cnpj", "municipio", "uf", "endereco"]:
                    if name not in columns:
                        raise ValueError("Unknown Ministry workbook columns")
                continue
            if columns:
                cnpj = re.sub(r"\D", "", values.get(columns["cnpj"], ""))
                if len(cnpj) == 14 and cnpj.startswith("06626253"):
                    yield (cnpj, municipal_key(values[columns["municipio"]], values[columns["uf"]]),
                           folded(values[columns["endereco"]]))
        if not columns:
            raise ValueError("Ministry workbook header missing")


def compare_program(snapshot, workbook):
    addresses = set()
    cities = set()
    for store in snapshot["stores"]:
        address = store["address"]
        city = municipal_key(address["city"], address["state"])
        cities.add(city)
        addresses.add((city, folded(address["street"])))
    registered = {cnpj: (city, address) for cnpj, city, address in program_rows(workbook)}
    if not registered:
        raise ValueError("No Pague Menos establishments found in the supplied workbook")
    registered_cities = {city for city, address in registered.values()}
    return {
        "surveyObservedAt": snapshot["observedAt"],
        "programWorkbookSHA256": hashlib.sha256(workbook.read_bytes()).hexdigest(),
        "programEstablishments": len(registered),
        "programMunicipalities": len(registered_cities),
        "municipalitiesInBoth": len(registered_cities & cities),
        "exactCityAndStreetAddress": sum(place in addresses for place in registered.values()),
        "missingMunicipalities": sorted(registered_cities - cities),
    }


def compare_cnes(snapshot, archive, municipalities):
    with municipalities.open(encoding="utf-8") as file:
        city_by_code = {
            str(m["id"])[:6]: municipal_key(m["nome"], m["regiao-imediata"]["regiao-intermediaria"]["UF"]["sigla"])
            for m in json.load(file)
        }
    # The directory has one street field with the number. CNES supplies the two separately.
    directory_cities = set()
    directory_ids = defaultdict(set)
    directory_pins = defaultdict(list)
    for store in snapshot["stores"]:
        address = store["address"]
        city = municipal_key(address["city"], address["state"])
        directory_cities.add(city)
        directory_ids[city, folded(address["street"])].add(store["id"])
        pin = coordinates(address.get("latitude"), address.get("longitude"))
        if pin:
            directory_pins[city[1], street_key(address["street"])].append((store["id"], city, pin))

    locations = defaultdict(set)
    owners = defaultdict(set)
    registry_pins = defaultdict(set)
    with ZipFile(archive) as source, source.open("cnes_estabelecimentos.csv") as raw:
        rows = csv.DictReader(io.TextIOWrapper(raw, encoding="latin-1", newline=""), delimiter=";")
        fields = {"NU_CNPJ", "NO_FANTASIA", "TP_UNIDADE", "CO_MOTIVO_DESAB", "CO_IBGE",
                  "NO_LOGRADOURO", "NU_ENDERECO", "NU_LATITUDE", "NU_LONGITUDE"}
        if not fields.issubset(rows.fieldnames or []):
            raise ValueError("Unknown CNES establishment columns")
        for row in rows:
            cnpj = row["NU_CNPJ"].strip()
            if not re.fullmatch(r"06626253[0-9]{6}", cnpj) or row["TP_UNIDADE"] != "43" or row["CO_MOTIVO_DESAB"].strip():
                continue
            brand = folded(row["NO_FANTASIA"])
            if not re.search(r"\bpague\s*menos\b", brand) or "extrafarma" in brand:
                continue
            city = city_by_code.get(row["CO_IBGE"])
            if not city:
                raise ValueError("IBGE municipality missing for a qualifying CNES pharmacy: " + row["CO_IBGE"])
            street, number = folded(row["NO_LOGRADOURO"]), folded(row["NU_ENDERECO"])
            # Missing, S/N and zero house numbers cannot identify a storefront.
            address = f"{street} {number}" if street and re.fullmatch(r"[1-9][0-9]*[a-z]?", number) else None
            key = (city, address)
            locations[cnpj].add(key)
            owners[key].add(cnpj)
            if address and city not in directory_cities:
                registry_pins[key].add(coordinates(row["NU_LATITUDE"], row["NU_LONGITUDE"]))
    if not locations:
        raise ValueError("No qualifying Pague Menos pharmacies in the CNES register")
    cities = {city for city, _ in owners}
    matches = 0
    candidates_by_store = defaultdict(list)
    for keys in locations.values():
        if len(keys) != 1:
            continue
        key = next(iter(keys))
        city, address = key
        if not address or len(owners[key]) != 1:
            continue
        if len(directory_ids.get(key, ())) == 1:
            matches += 1
        pins = registry_pins.get(key, set())
        if len(pins) == 1 and None not in pins:
            pin = next(iter(pins))
            nearby = {store_id: label for store_id, label, location in directory_pins.get((city[1], street_key(address)), ())
                      if metres(pin, location) <= 100}
            if len(nearby) == 1:
                store_id, listed_city = next(iter(nearby.items()))
                candidates_by_store[store_id].append((city, listed_city))
    corroborated_labels = defaultdict(list)
    for candidates in candidates_by_store.values():
        if len(candidates) == 1:
            registered_city, listed_city = candidates[0]
            corroborated_labels[registered_city].append(listed_city)
    with archive.open("rb") as file:
        digest = hashlib.sha256()
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(chunk)
    return {
        "surveyObservedAt": snapshot["observedAt"],
        "cnesArchiveSHA256": digest.hexdigest(),
        "ibgeMunicipalitiesSHA256": hashlib.sha256(municipalities.read_bytes()).hexdigest(),
        "directoryBranches": len(snapshot["stores"]),
        "registeredPharmacies": len(locations),
        "registeredMunicipalities": len(cities),
        "municipalitiesInBoth": len(cities & directory_cities),
        "uniqueExactCityStreetAndNumber": matches,
        "establishmentsWithoutExactCityStreetAndNumber": len(locations) - matches,
        "municipalityLabelsNotInDirectory": sorted(cities - directory_cities),
        "differentLabelsWithAddressEvidence": [
            {"registeredCity": city, "listedCities": sorted(set(labels)), "addresses": len(labels)}
            for city, labels in sorted(corroborated_labels.items())
        ],
        "municipalityLabelsWithoutNameOrAddressEvidence": sorted(cities - directory_cities - corroborated_labels.keys()),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("survey", type=Path)
    parser.add_argument("register", type=Path, help="Farmácia Popular workbook or CNES establishment CSV zip")
    parser.add_argument("--ibge-municipalities", type=Path, help="use the CNES register with this IBGE municipality JSON file")
    args = parser.parse_args()
    with gzip.open(args.survey, "rt", encoding="utf-8") as file:
        snapshot = json.load(file)
    if args.ibge_municipalities:
        report = compare_cnes(snapshot, args.register, args.ibge_municipalities)
    else:
        report = compare_program(snapshot, args.register)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
