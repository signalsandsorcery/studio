"""Gateway-hosted arranger SPA: index at /arranger, asset passthrough,
deep-link fallback to index.html, path-traversal safety, 404 when unbundled."""
import pytest

from app.config import settings


@pytest.fixture
def webapp_dir(tmp_path, monkeypatch):
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("<html>ARRANGER-SPA</html>")
    (tmp_path / "assets" / "app.js").write_text("console.log('spa')")
    monkeypatch.setattr(settings, "arranger_webapp_dir", str(tmp_path))
    return tmp_path


def test_serves_index_and_assets(client, webapp_dir):
    assert "ARRANGER-SPA" in client.get("/arranger").text
    assert "ARRANGER-SPA" in client.get("/arranger/").text
    assert "console.log" in client.get("/arranger/assets/app.js").text


def test_deep_links_fall_back_to_index(client, webapp_dir):
    assert "ARRANGER-SPA" in client.get("/arranger/p/some-project-uuid").text


def test_path_traversal_serves_index_not_files(client, webapp_dir):
    response = client.get("/arranger/..%2f..%2fetc%2fpasswd")
    assert response.status_code == 200
    assert "ARRANGER-SPA" in response.text


def test_404_when_not_bundled(client, monkeypatch):
    monkeypatch.setattr(settings, "arranger_webapp_dir", "/nope/webapp")
    assert client.get("/arranger").status_code == 404
