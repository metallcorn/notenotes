"""Песочница run_python: что её код видит на диске рядом с приложением."""
from pathlib import Path

from app import incoming
from app.core.config import get_settings
from app.tools.python_sandbox import run_python


async def test_sandbox_code_cannot_read_uploads():
    """Код ассистента исполняется в том же контейнере, что и приложение.
    Файлы загрузок ему не должны быть видны — ни списком, ни содержимым."""
    upload_dir = Path(get_settings().upload_dir)
    probe = upload_dir / "sandbox-probe.bin"
    probe.write_bytes(b"tajne")
    probe.chmod(0o644)
    code = (
        "import os\n"
        f"print(len(os.listdir({str(upload_dir)!r})))\n"
        f"print(open({str(probe)!r}, 'rb').read())\n"
    )
    try:
        # Как было: каталог открыт всем — и проверка ниже не пустая.
        upload_dir.chmod(0o755)
        before = await run_python(None, {"code": code})
        assert "tajne" in before["stdout"], before

        incoming.close_upload_dir()
        after = await run_python(None, {"code": code})
        assert "tajne" not in after["stdout"]
        assert "PermissionError" in after["stderr"]
    finally:
        upload_dir.chmod(0o700)
        probe.unlink()
