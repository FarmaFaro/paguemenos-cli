import csv
import io
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile


compare_cnes = runpy.run_path(str(Path(__file__).with_name("check-registered-cities.py")))["compare_cnes"]


class DirectoryAuditTest(unittest.TestCase):
    def test_cnes_counts_eligible_pharmacies_and_only_unique_numbered_addresses(self):
        def registered(suffix, **changes):
            return {"NU_CNPJ": "06626253" + suffix, "NO_FANTASIA": "Farmácias Pague Menos",
                    "TP_UNIDADE": "43", "CO_MOTIVO_DESAB": "", "CO_IBGE": "123456",
                    "NO_LOGRADOURO": "Rua A", "NU_ENDERECO": "8", "NU_LATITUDE": "-12", "NU_LONGITUDE": "-47", **changes}

        rows = [registered("000001"), registered("000001"),  # duplicate registration
                registered("000002", NU_ENDERECO="S/N"),
                registered("000003", CO_IBGE="234567", NO_LOGRADOURO="Senador Exemplo"),
                registered("000004", NU_ENDERECO="10"), registered("000005", NU_ENDERECO="10"),
                registered("000006", NU_ENDERECO="12"),
                registered("000007", NO_FANTASIA="Extrafarma Pague Menos"),
                registered("000008", CO_MOTIVO_DESAB="08"), registered("000009", TP_UNIDADE="84"),
                registered("000010", NU_CNPJ="99999999000010"), registered("000011", NO_FANTASIA="Outra marca")]
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            text = io.StringIO()
            writer = csv.DictWriter(text, fieldnames=list(rows[0]), delimiter=";")
            writer.writeheader()
            writer.writerows(rows)
            archive = base / "source.zip"
            with ZipFile(archive, "w") as source:
                source.writestr("cnes_estabelecimentos.csv", text.getvalue().encode("latin-1"))
            cities = base / "municipios.json"
            cities.write_text(json.dumps([
                {"id": code, "nome": name, "regiao-imediata": {"regiao-intermediaria": {"UF": {"sigla": "PE"}}}}
                for code, name in [(1234560, "Cidade"), (2345670, "Outra")]
            ]), encoding="utf-8")
            snapshot = {"observedAt": "2026-11-28", "stores": [
                {"id": str(i), "address": {"street": street, "city": "CIDADE", "state": "PE"}}
                for i, street in enumerate(["Rua A, 8", "Rua A, S/N", "Rua A, 10", "Rua A, 12", "Rua A, 12"])
            ]}
            for store_id, latitude in [("near", -12.0002), ("distant", -12.1)]:
                snapshot["stores"].append({"id": store_id, "address": {"street": "Av. Senador Exemplo, 8",
                    "city": "Outro nome", "state": "PE", "latitude": latitude, "longitude": -47}})
            report = compare_cnes(snapshot, archive, cities)
            self.assertEqual(report["registeredPharmacies"], 6)
            self.assertEqual(report["uniqueExactCityStreetAndNumber"], 1)
            self.assertEqual(report["establishmentsWithoutExactCityStreetAndNumber"], 5)
            self.assertEqual(report["municipalityLabelsNotInDirectory"], [("outra", "pe")])
            self.assertEqual(report["differentLabelsWithAddressEvidence"], [
                {"registeredCity": ("outra", "pe"), "listedCities": [("outro nome", "pe")], "addresses": 1}])
            self.assertEqual(report["municipalityLabelsWithoutNameOrAddressEvidence"], [])
            snapshot["stores"][-1]["address"]["latitude"] = -12.0003
            ambiguous = compare_cnes(snapshot, archive, cities)
            self.assertEqual(ambiguous["municipalityLabelsWithoutNameOrAddressEvidence"], [("outra", "pe")])
            cities.write_text("[]", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "IBGE municipality missing"):
                compare_cnes(snapshot, archive, cities)


if __name__ == "__main__":
    unittest.main()
