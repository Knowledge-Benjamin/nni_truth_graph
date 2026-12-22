from ai_engine.scripts import repair_neo4j_identity as repair


class FakeResult:
    def __init__(self, value=None, rows=None):
        self.value = value
        self.rows = rows or []

    def data(self):
        return self.rows

    def single(self):
        return self.value


class FakeTransaction:
    def __init__(self, entity_duplicates=None):
        self.queries = []
        self.entity_duplicates = entity_duplicates or []
        self.merge_calls = []
        self.merged = False

    def run(self, query, **parameters):
        self.queries.append(query)
        if query == repair.BACKFILL_UNIQUE_PREDICATE_IDS_QUERY:
            return FakeResult({"updated": 2})
        if query == repair.ENTITY_DUPLICATE_DETAILS_QUERY:
            return FakeResult(rows=[] if self.merged else self.entity_duplicates)
        if query == repair.INVESTIGATION_DUPLICATE_DETAILS_QUERY:
            return FakeResult(rows=[])
        if "apoc.refactor.mergeNodes" in query:
            self.merge_calls.append(parameters["node_ids"])
            self.merged = True
            return FakeResult({"survivor": "entity-1"})
        return FakeResult(rows=[])


class FakeSession:
    def __init__(self):
        self.tx = FakeTransaction()
        self.write_called = False

    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc_value, _traceback):
        return False

    def execute_read(self, operation):
        return operation(self.tx)

    def execute_write(self, operation):
        self.write_called = True
        return operation(self.tx)


class FakeDriver:
    def __init__(self, entity_duplicates=None):
        self.fake_session = FakeSession()
        self.fake_session.tx = FakeTransaction(entity_duplicates)

    def session(self):
        return self.fake_session


def test_inspection_is_read_only_and_reports_identity_shapes():
    driver = FakeDriver()

    report = repair.inspect_graph(driver)

    assert "investigation_duplicate_ids" in report
    assert "entity_duplicate_names" in report
    assert "predicate_mapping_summary" in report
    assert "constraints" in report
    assert driver.fake_session.write_called is False
    assert all(
        not query.lstrip().upper().startswith(("CREATE", "MERGE", "SET", "DELETE"))
        for query in driver.fake_session.tx.queries
    )


def test_backfill_only_runs_exact_match_unique_candidate_query():
    driver = FakeDriver()

    updated = repair.backfill_unique_predicate_ids(driver)

    assert updated == 2
    assert driver.fake_session.write_called
    assert driver.fake_session.tx.queries == [
        repair.BACKFILL_UNIQUE_PREDICATE_IDS_QUERY
    ]
    assert "size(candidates) = 1" in repair.BACKFILL_UNIQUE_PREDICATE_IDS_QUERY
    assert "DETACH DELETE" not in repair.BACKFILL_UNIQUE_PREDICATE_IDS_QUERY


def _entity_duplicate_records(second_properties=None, second_links=None):
    return [
        {
            "identity": "Example Entity",
            "element_id": "entity-1",
            "node": "entity-1",
            "node_properties": {"name": "Example Entity", "mention_count": 4},
            "links": [{"type": "HAS_SUBJECT", "neighbor_key": "claim-1"}],
        },
        {
            "identity": "Example Entity",
            "element_id": "entity-2",
            "node": "entity-2",
            "node_properties": second_properties
            or {"name": "Example Entity", "mention_count": 4},
            "links": second_links
            or [{"type": "HAS_SUBJECT", "neighbor_key": "claim-1"}],
        },
    ]


def test_merge_keeps_only_duplicate_groups_with_identical_properties_and_links():
    driver = FakeDriver(_entity_duplicate_records())

    merged = repair.merge_exact_duplicate_nodes(driver)

    assert merged == [{
        "label": "Entity",
        "identity": "Example Entity",
        "merged_nodes": 2,
        "survivor": "entity-1",
    }]
    assert driver.fake_session.tx.merge_calls == [["entity-1", "entity-2"]]
    merge_query = next(
        query for query in driver.fake_session.tx.queries
        if "apoc.refactor.mergeNodes" in query
    )
    assert "MATCH (n)" in merge_query
    assert "elementId(n) IN $node_ids" in merge_query
    assert "properties: 'discard', mergeRels: true" in merge_query


def test_merge_preserves_duplicate_groups_with_different_graph_data():
    driver = FakeDriver(_entity_duplicate_records(
        second_properties={"name": "Example Entity", "mention_count": 9}
    ))

    merged = repair.merge_exact_duplicate_nodes(driver)

    assert merged == []
    assert driver.fake_session.tx.merge_calls == []
