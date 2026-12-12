import pytest

from appplatform.declared import declared_app, declared_jobs, verify_jobs


def _write(tmp_path, text):
    p = tmp_path / "app.yaml"
    p.write_text(text, encoding="utf-8")
    return str(p)


def noop(_req):
    return None


def test_declared_jobs_reads_names_in_order(tmp_path):
    path = _write(
        tmp_path,
        "name: x\njobs:\n  - name: add-note\n    timeout: 30s\n  - name: nightly\n    schedule: '0 3 * * *'\n",
    )
    assert declared_jobs(path) == ["add-note", "nightly"]


def test_declared_jobs_no_jobs_and_bad_input(tmp_path):
    assert declared_jobs(_write(tmp_path, "name: x\n")) == []
    with pytest.raises(ValueError):
        declared_jobs(_write(tmp_path, "jobs: ["))
    with pytest.raises(ValueError):
        declared_jobs(_write(tmp_path, "jobs:\n  - name: Bad_Name\n"))
    with pytest.raises(ValueError):
        declared_jobs(_write(tmp_path, "jobs:\n  - timeout: 5s\n"))


def test_declared_jobs_rejects_duplicates(tmp_path):
    with pytest.raises(ValueError):
        declared_jobs(_write(tmp_path, "jobs:\n  - name: a\n  - name: a\n"))


def test_verify_jobs_matching_sets_pass():
    verify_jobs(["b", "a"], {"a": noop, "b": noop})
    verify_jobs([], {})


def test_verify_jobs_declared_without_func_fails():
    with pytest.raises(ValueError) as e:
        verify_jobs(["a", "b"], {"a": noop})
    assert "'b'" in str(e.value)
    assert "'a'" not in str(e.value)


def test_verify_jobs_func_without_declaration_fails():
    with pytest.raises(ValueError) as e:
        verify_jobs(["a"], {"a": noop, "z": noop})
    assert "'z'" in str(e.value)
    assert "'a'" not in str(e.value)


def test_verify_jobs_none_func_fails():
    with pytest.raises(ValueError) as e:
        verify_jobs(["a"], {"a": None})
    assert "'a'" in str(e.value)


def test_verify_jobs_reports_both_directions():
    with pytest.raises(ValueError) as e:
        verify_jobs(["a"], {"z": noop})
    assert "'a'" in str(e.value)
    assert "'z'" in str(e.value)


def test_declared_app_reads_fields(tmp_path):
    app = declared_app(_write(tmp_path, "name: my-app\nnotifs: true\nnotifs_id: a0b0c0d0e0\n"))
    assert app.name == "my-app"
    assert app.notifs is True
    assert app.notifs_id == "a0b0c0d0e0"


def test_declared_app_defaults_and_fail_closed(tmp_path):
    app = declared_app(_write(tmp_path, "name: my-app\n"))
    assert app.notifs is False
    assert app.notifs_id == ""
    # A parse error, a missing file and a non-mapping file all give notifs=False.
    assert declared_app(_write(tmp_path, "notifs: [")).notifs is False
    assert declared_app(str(tmp_path / "absent.yaml")).notifs is False
    assert declared_app(_write(tmp_path, "- notifs\n")).notifs is False
    # Only a real boolean true opts in.
    assert declared_app(_write(tmp_path, "notifs: 'yes'\n")).notifs is False
