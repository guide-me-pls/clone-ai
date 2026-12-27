"""Shared fixture for Airbus AMM English-index storage checks (T3/T5)."""
from __future__ import annotations

import inspect
import os

import _harness as H

SGML = '''<AMM MODEL="TF-N" TSN="90" REVDATE="20261101" CUS="CSZ" EFFLEN="3" EFFTYPE="CEC">
<TITLE>Aircraft Maintenance Manual</TITLE><MFMATR><EFFXREF KEY="FLEET"><TITLE>Aircraft</TITLE>
<EFFDATA><MODTYPE>320-214</MODTYPE><CEC>004</CEC><MSNBR>02909</MSNBR><ACN>B-6358</ACN></EFFDATA>
</EFFXREF></MFMATR>
<CHAPTER KEY="C1" CHAPNBR="05" CHAPPREF="CFM"><TITLE>Limits</TITLE>
<SECTION KEY="S1" SECTNBR="21"><TITLE>Inspections</TITLE>
<SUBJECT KEY="SU1" SUBJNBR="00"><TITLE>General</TITLE>
<PGBLK KEY="PB1" PGBLKNBR="06" CONFNBR="01"><TITLE>Checks</TITLE>
<TASK KEY="T1" CHAPNBR="05" SECTNBR="21" SUBJNBR="00" FUNC="200" SEQ="001" CONFLTR="A" CHG="U" REVDATE="20260801">
<EFFECT EFFRG="004004"></EFFECT><TITLE>Check a system</TITLE>
<TOPIC><TITLE>Procedure</TITLE>
<SUBTASK KEY="ST1" CHAPNBR="05" SECTNBR="21" SUBJNBR="00" FUNC="860" SEQ="053" CONFLTR="F" CHG="R" REVDATE="20261101">
<EFFECT EFFRG="004005"></EFFECT><CHGDESC>First change.</CHGDESC>
<PARA>One paragraph</PARA>
</SUBTASK></TOPIC></TASK></PGBLK></SUBJECT></SECTION></CHAPTER></AMM>'''


def _store_module():
    module = H.find_module_with_function("_store_english_index")
    assert module is not None, "_store_english_index implementation not found"
    return module


def run_store_english_index(*, translation_enabled: bool):
    from sqlalchemy import select
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import (
        AirbusAmmAircraft, AirbusAmmImport, AirbusAmmNode, AirbusAmmTranslationItem,
    )

    module = _store_module()
    source_mod = H.find_module_with_class("AirbusAmmSource")
    assert source_mod is not None, "AirbusAmmSource not found"
    sgml_path = H.write_scratch(f"airbus-{translation_enabled}.sgm", SGML)
    source = source_mod.AirbusAmmSource(sgml_path)

    engine, factory = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport, AirbusAmmAircraft, AirbusAmmNode, AirbusAmmTranslationItem],
        name=f"airbus-store-{translation_enabled}.db",
    )
    if hasattr(module, "AsyncSessionLocal"):
        module.AsyncSessionLocal = factory

    async def seed():
        async with factory() as db:
            db.add(AmmManualVersion(
                id="v-air", manual_code="amm-a320-a321", aircraft_type="A320/A321",
                version_name="R90", process_status="解析中", publish_status=0,
                bucket_name="taskcard",
            ))
            db.add(AirbusAmmImport(version_id="v-air", source_size=100, queued_at=__import__("datetime").datetime.now()))
            await db.commit()

    H.run(seed())
    fn = getattr(module, "_store_english_index")
    params = list(inspect.signature(fn).parameters)
    old_env = os.environ.get("TOOLBOX_TRANSLATION_ENABLED")
    os.environ["TOOLBOX_TRANSLATION_ENABLED"] = "true" if translation_enabled else "false"
    H.reset_translation_state()
    try:
        async def invoke():
            async with factory() as db:
                version = await db.get(AmmManualVersion, "v-air")
                job = await db.get(AirbusAmmImport, "v-air")
                if params and params[0] == "db":
                    await fn(db, version, job, source, ["G1.svg"], None)
                else:
                    await fn(version, job, source, ["G1.svg"], None)

        H.run(invoke())
    finally:
        if old_env is None:
            os.environ.pop("TOOLBOX_TRANSLATION_ENABLED", None)
        else:
            os.environ["TOOLBOX_TRANSLATION_ENABLED"] = old_env
        H.reset_translation_state()

    async def read_back():
        async with factory() as db:
            version = await db.get(AmmManualVersion, "v-air")
            job = await db.get(AirbusAmmImport, "v-air")
            items = (await db.execute(select(AirbusAmmTranslationItem))).scalars().all()
            return {
                "status": version.process_status,
                "english_ready_at": job.english_ready_at,
                "translation_total": job.translation_total,
                "kinds": sorted({item.kind for item in items}),
                "items": len(items),
            }

    return H.run(read_back())
