"""Project folders + manual ordering: CRUD, drag-move semantics, the
projects-are-never-deleted-by-folder-ops guarantee, and tenancy scoping."""
import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Folder, Project
from app.models.user import User
from app.services.arranger.storage import get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest


@pytest.fixture
def arranger_client(client):
    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "test_clerk_user_123",
        "email": "test@example.com",
    }
    app.dependency_overrides[get_storage] = lambda: FakeStorage()
    return client


def connect_project(arranger_client, document_id: str, title: str) -> str:
    """Connect a project the same way the desktop does — via begin push."""
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": document_id, "title": title, "manifest": make_manifest()},
    ).json()
    return plan["project_id"]


def listing(arranger_client) -> dict:
    return arranger_client.get("/v1/arranger/projects").json()


def test_create_folder_appends_and_lists_in_order(arranger_client):
    a = arranger_client.post("/v1/arranger/folders", json={"name": "Club"})
    b = arranger_client.post("/v1/arranger/folders", json={"name": "Ambient"})
    assert a.status_code == 201 and b.status_code == 201
    body = listing(arranger_client)
    assert [f["name"] for f in body["folders"]] == ["Club", "Ambient"]
    assert [f["sort_order"] for f in body["folders"]] == [0, 1]


def test_move_project_into_folder_and_reorder(arranger_client):
    p1 = connect_project(arranger_client, "doc-1", "One")
    p2 = connect_project(arranger_client, "doc-2", "Two")
    p3 = connect_project(arranger_client, "doc-3", "Three")
    folder = arranger_client.post("/v1/arranger/folders", json={"name": "Club"}).json()

    # Drag two projects into the folder.
    r = arranger_client.patch(
        f"/v1/arranger/projects/{p1}/location",
        json={"folder_id": folder["folder_id"], "position": 0},
    )
    assert r.status_code == 200
    arranger_client.patch(
        f"/v1/arranger/projects/{p2}/location",
        json={"folder_id": folder["folder_id"], "position": 0},
    )

    body = listing(arranger_client)
    by_id = {p["project_id"]: p for p in body["projects"]}
    assert by_id[p1]["folder_id"] == folder["folder_id"]
    assert by_id[p2]["folder_id"] == folder["folder_id"]
    assert by_id[p3]["folder_id"] is None
    # p2 was dropped at position 0, above p1.
    assert (by_id[p2]["sort_order"], by_id[p1]["sort_order"]) == (0, 1)

    # Reorder within the folder: p1 back to the top.
    arranger_client.patch(
        f"/v1/arranger/projects/{p1}/location",
        json={"folder_id": folder["folder_id"], "position": 0},
    )
    by_id = {p["project_id"]: p for p in listing(arranger_client)["projects"]}
    assert (by_id[p1]["sort_order"], by_id[p2]["sort_order"]) == (0, 1)

    # Drag back to root at the top: root order is p1 then p3.
    arranger_client.patch(
        f"/v1/arranger/projects/{p1}/location", json={"folder_id": None, "position": 0}
    )
    by_id = {p["project_id"]: p for p in listing(arranger_client)["projects"]}
    assert by_id[p1]["folder_id"] is None
    assert (by_id[p1]["sort_order"], by_id[p3]["sort_order"]) == (0, 1)
    # The folder it left was re-packed: p2 is alone at 0.
    assert by_id[p2]["sort_order"] == 0


def test_delete_folder_refuses_while_it_holds_projects(arranger_client, db):
    """A non-empty folder is NOT deletable — no silent spill-to-root, and no
    chance of a folder op becoming a way to lose projects."""
    p1 = connect_project(arranger_client, "doc-1", "One")
    p2 = connect_project(arranger_client, "doc-2", "Two")
    folder = arranger_client.post("/v1/arranger/folders", json={"name": "Doomed"}).json()
    for pid in (p1, p2):
        arranger_client.patch(
            f"/v1/arranger/projects/{pid}/location",
            json={"folder_id": folder["folder_id"], "position": 99},
        )

    resp = arranger_client.delete(f"/v1/arranger/folders/{folder['folder_id']}")
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["error"] == "folder_not_empty"
    assert detail["project_count"] == 2
    assert "Doomed" in detail["message"]

    db.expire_all()
    assert db.query(Folder).count() == 1  # folder survives
    assert db.query(Project).count() == 2  # and so do its projects
    body = listing(arranger_client)
    assert [f["name"] for f in body["folders"]] == ["Doomed"]
    assert all(p["folder_id"] == folder["folder_id"] for p in body["projects"])


def test_delete_folder_succeeds_once_emptied(arranger_client, db):
    p1 = connect_project(arranger_client, "doc-1", "One")
    folder = arranger_client.post("/v1/arranger/folders", json={"name": "Temp"}).json()
    arranger_client.patch(
        f"/v1/arranger/projects/{p1}/location",
        json={"folder_id": folder["folder_id"], "position": 0},
    )
    assert (
        arranger_client.delete(f"/v1/arranger/folders/{folder['folder_id']}").status_code
        == 409
    )

    # Drag the project back out, then the folder deletes cleanly.
    arranger_client.patch(
        f"/v1/arranger/projects/{p1}/location", json={"folder_id": None, "position": 0}
    )
    resp = arranger_client.delete(f"/v1/arranger/folders/{folder['folder_id']}")
    assert resp.status_code == 200
    assert resp.json()["deleted"] is True

    db.expire_all()
    assert db.query(Folder).count() == 0
    assert db.query(Project).count() == 1  # the project is untouched


def test_deleting_the_last_project_frees_its_folder(arranger_client, db):
    """The other way to empty a folder: purge the project itself."""
    p1 = connect_project(arranger_client, "doc-1", "One")
    folder = arranger_client.post("/v1/arranger/folders", json={"name": "Solo"}).json()
    arranger_client.patch(
        f"/v1/arranger/projects/{p1}/location",
        json={"folder_id": folder["folder_id"], "position": 0},
    )

    assert arranger_client.delete(f"/v1/arranger/projects/{p1}").status_code == 200
    db.expire_all()
    assert db.query(Project).count() == 0
    resp = arranger_client.delete(f"/v1/arranger/folders/{folder['folder_id']}")
    assert resp.status_code == 200
    assert db.query(Folder).count() == 0


def test_rename_and_reorder_folder(arranger_client):
    a = arranger_client.post("/v1/arranger/folders", json={"name": "A"}).json()
    arranger_client.post("/v1/arranger/folders", json={"name": "B"})

    resp = arranger_client.patch(
        f"/v1/arranger/folders/{a['folder_id']}",
        json={"name": "A renamed", "position": 1},
    )
    assert resp.status_code == 200
    body = listing(arranger_client)
    assert [f["name"] for f in body["folders"]] == ["B", "A renamed"]

    empty = arranger_client.patch(f"/v1/arranger/folders/{a['folder_id']}", json={})
    assert empty.status_code == 422
    assert empty.json()["detail"]["error"] == "nothing_to_update"


def test_folders_are_user_scoped(arranger_client):
    p1 = connect_project(arranger_client, "doc-1", "Mine")
    folder = arranger_client.post("/v1/arranger/folders", json={"name": "Mine"}).json()

    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "another_user", "email": "other@example.com",
    }
    # Another user can't see, rename, delete, or file things into my folder.
    assert listing(arranger_client)["folders"] == []
    assert (
        arranger_client.patch(
            f"/v1/arranger/folders/{folder['folder_id']}", json={"name": "stolen"}
        ).status_code
        == 404
    )
    assert (
        arranger_client.delete(f"/v1/arranger/folders/{folder['folder_id']}").status_code
        == 404
    )
    other_project = connect_project(arranger_client, "doc-x", "Theirs")
    assert (
        arranger_client.patch(
            f"/v1/arranger/projects/{other_project}/location",
            json={"folder_id": folder["folder_id"], "position": 0},
        ).status_code
        == 404
    )
    # And my project is invisible to them entirely.
    assert (
        arranger_client.patch(
            f"/v1/arranger/projects/{p1}/location", json={"position": 0}
        ).status_code
        == 404
    )
