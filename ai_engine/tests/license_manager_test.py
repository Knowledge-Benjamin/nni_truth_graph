from ai_engine.core import license_manager


class FakeCursor:
    def __init__(self):
        self.executed = []

    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc_value, _traceback):
        return False

    def execute(self, query, params):
        self.executed.append((query, params))

    def fetchone(self):
        return (1,)


class FakeConnection:
    def __init__(self):
        self.fake_cursor = FakeCursor()
        self.committed = False

    def cursor(self):
        return self.fake_cursor

    def commit(self):
        self.committed = True


def test_license_verification_only_accepts_rs256(monkeypatch):
    class FakeJWT:
        def decode(self, token, public_key, algorithms):
            self.arguments = (token, public_key, algorithms)
            return {"credits": 5}

    fake_jwt = FakeJWT()
    connection = FakeConnection()
    monkeypatch.setattr(license_manager, "jwt", fake_jwt)
    monkeypatch.setattr(license_manager, "LICENSE_PUB_KEY", "rsa-public-key")
    monkeypatch.setattr(license_manager, "_ensure_license_table", lambda _connection: None)

    result = license_manager.apply_license_key(connection, "signed-token")

    assert fake_jwt.arguments == ("signed-token", "rsa-public-key", ["RS256"])
    assert result == {"status": "success", "added": 5}
    assert connection.committed
