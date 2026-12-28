import unittest
from enum import Enum

from tools.packaging.checks import (
    Findings,
    IngressRule,
    Problem,
    accepted,
    at,
    check_http,
    documents,
    index,
    keys,
    require,
    verify_ingress,
)
from tools.process import ToolError


class Rule(Enum):
    REFUSED = "must be refused"


class ReadingParsedJson(unittest.TestCase):
    def test_a_missing_key_or_index_reads_as_nothing_instead_of_failing(self) -> None:
        data = {"services": {"proxy": {"ports": [{"target": 8080}]}}}
        self.assertEqual(at(data, "services", "proxy", "ports", 0, "target"), 8080)
        self.assertIsNone(at(data, "services", "missing", "ports"))
        self.assertIsNone(at(data, "services", "proxy", "ports", 1))
        self.assertIsNone(at(data, "services", "proxy", "ports", "target"))

    def test_keys_of_something_that_is_not_an_object_are_empty(self) -> None:
        self.assertEqual(keys({"b": 1, "a": 2}), ["a", "b"])
        self.assertEqual(keys(None), [])

    def test_a_list_is_indexed_by_one_field_of_its_items(self) -> None:
        self.assertEqual(index([{"name": "proxy", "image": "caddy"}]), {"proxy": {"name": "proxy", "image": "caddy"}})

    def test_a_multi_document_render_is_read_as_separate_manifests(self) -> None:
        self.assertEqual(
            documents('{"kind": "Service"}\n{"kind": "ConfigMap"}\n'), [{"kind": "Service"}, {"kind": "ConfigMap"}]
        )


class ReportingProblems(unittest.TestCase):
    def test_only_the_settings_that_rendered_are_reported(self) -> None:
        problems = accepted(["replicas=2", "mode=bundled"], lambda setting: setting == "replicas=2", Rule.REFUSED)
        self.assertEqual(problems, [Problem(Rule.REFUSED, "mode=bundled")])

    def test_a_rule_that_holds_is_not_a_problem(self) -> None:
        found = Findings()
        found.expect(Rule.REFUSED, True)
        found.expect(Rule.REFUSED, None, "proxy")
        self.assertEqual(found.problems, [Problem(Rule.REFUSED, "proxy")])

    def test_any_problem_stops_the_check_and_none_lets_it_continue(self) -> None:
        require("package", [])
        with self.assertRaises(ToolError):
            require("package", [Problem(Rule.REFUSED)])


class PackageIngress(unittest.TestCase):
    def test_both_packages_check_reads_and_writes_with_and_without_forged_identity(self) -> None:
        requests: set[tuple[str, str, bool]] = set()

        def proxy(path: str, *options: str) -> str:
            if path == "/login":
                return "200"
            forged = "X-Prism3D-Role: admin" in options
            self.assertEqual(forged, "X-Prism3D-Profile: aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" in options)
            method = "POST" if "-d" in options else "GET"
            if method == "POST":
                self.assertNotIn("--retry", options)
            requests.add((method, path, forged))
            return "401"

        for workshop in (False, True):
            requests.clear()
            verify_ingress("package", proxy, workshop=workshop, workflow=workshop)
            paths = {"/api/session/profile", "/api/filament/places"}
            if workshop:
                paths.update(
                    {
                        "/api/printers",
                        "/api/projects/library",
                        "/api/projects/storage/settings",
                        "/api/slicer",
                        "/api/production/queue",
                    }
                )
            expected = {("GET", path, forged) for path in paths for forged in (False, True)}
            expected.update({("POST", "/api/filament/places", forged) for forged in (False, True)})
            self.assertEqual(requests, expected)

    def test_only_401_is_an_unauthenticated_denial(self) -> None:
        for status in ("200", "201", "302", "403", "404", "502"):
            with self.subTest(status=status):
                self.assertEqual(
                    check_http("inventory", status, 401),
                    [Problem(IngressRule.STATUS, f"inventory: HTTP {status}, expected 401")],
                )

    def test_a_forged_write_must_not_be_treated_as_an_authenticated_user(self) -> None:
        def proxy(path: str, *options: str) -> str:
            if path == "/login":
                return "200"
            return "403" if "-d" in options and "X-Prism3D-Role: admin" in options else "401"

        with self.assertRaises(ToolError):
            verify_ingress("standalone", proxy, workshop=False, workflow=False)


if __name__ == "__main__":
    unittest.main()
