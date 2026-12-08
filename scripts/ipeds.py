"""Convert the official NCES HD ZIP into an allowlisted campus JSON file."""
import csv
import io
import json
import sys
import zipfile

STATES = set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VA WA WV WI WY".split())
LEVELS = {"1": "four-year", "2": "two-year", "3": "less-than-two-year"}

year = int(sys.argv[2])

def coordinate(value, limit):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if -limit <= number <= limit else None

with zipfile.ZipFile(sys.argv[1]) as archive:
    name = next(name for name in archive.namelist() if name.lower() == f"hd{year}.csv")
    raw = archive.read(name)
    try:
        source = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        source = raw.decode("cp1252").lstrip("\ufeff")
    rows = [
        {"id": row["UNITID"], "name": row["INSTNM"], "state": row["STABBR"],
         "institution_type": LEVELS.get(row["ICLEVEL"], "other"), "dataset_year": year,
         "homepage": row["WEBADDR"] or None,
         "latitude": coordinate(row.get("LATITUDE"), 90),
         "longitude": coordinate(row.get("LONGITUD"), 180)}
        for row in csv.DictReader(io.StringIO(source))
        if row["STABBR"] in STATES and row["CYACTIVE"] == "1"
    ]
if {row["state"] for row in rows} != STATES:
    raise ValueError("IPEDS extract does not cover all states and DC")
print(json.dumps(rows))
