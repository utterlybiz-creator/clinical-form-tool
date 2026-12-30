import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument, PDFHexString, PDFName } from "pdf-lib";
import { fillPdfForm, inspectPdfForm } from "../src/pdf-form.js";

async function createTestForm() {
  const document = await PDFDocument.create();
  const page = document.addPage([612, 792]);
  const form = document.getForm();

  const name = form.createTextField("patient.name");
  name.setMaxLength(40);
  name.addToPage(page, { x: 50, y: 700, width: 220, height: 24 });

  const notes = form.createTextField("clinical.notes");
  notes.enableMultiline();
  notes.addToPage(page, { x: 50, y: 600, width: 400, height: 80 });

  const consent = form.createCheckBox("patient.consent");
  consent.acroField.dict.set(PDFName.of("TU"), PDFHexString.fromText("Consent to treatment"));
  consent.acroField.dict.set(PDFName.of("TM"), PDFHexString.fromText("Treatment consent"));
  consent.addToPage(page, { x: 50, y: 560, width: 18, height: 18 });

  const sex = form.createRadioGroup("patient.sex");
  sex.addOptionToPage("Female", page, { x: 50, y: 520, width: 18, height: 18 });
  sex.addOptionToPage("Male", page, { x: 110, y: 520, width: 18, height: 18 });

  const province = form.createDropdown("patient.province");
  province.addOptions(["Ontario", "British Columbia"]);
  province.addToPage(page, { x: 50, y: 470, width: 180, height: 24 });

  const symptoms = form.createOptionList("clinical.symptoms");
  symptoms.addOptions(["Fatigue", "Pain", "Nausea"]);
  symptoms.enableMultiselect();
  symptoms.addToPage(page, { x: 50, y: 350, width: 180, height: 100 });

  return document.save({ useObjectStreams: false });
}

test("inspectPdfForm describes supported AcroForm fields", async () => {
  const pdf = await createTestForm();
  const inspection = await inspectPdfForm(pdf);

  assert.equal(inspection.pageCount, 1);
  assert.equal(inspection.fields.length, 6);
  assert.deepEqual(
    inspection.fields
      .map(({ name, type }) => ({ name, type }))
      .sort((left, right) => left.name.localeCompare(right.name)),
    [
      { name: "clinical.notes", type: "TextField" },
      { name: "clinical.symptoms", type: "OptionList" },
      { name: "patient.consent", type: "CheckBox" },
      { name: "patient.name", type: "TextField" },
      { name: "patient.province", type: "Dropdown" },
      { name: "patient.sex", type: "RadioGroup" },
    ],
  );
  assert.deepEqual(
    inspection.fields.find((field) => field.name === "patient.province").options,
    ["Ontario", "British Columbia"],
  );
  assert.equal(
    inspection.fields.find((field) => field.name === "clinical.notes").multiline,
    true,
  );
  assert.deepEqual(
    inspection.fields.find((field) => field.name === "patient.consent"),
    {
      name: "patient.consent",
      type: "CheckBox",
      options: [],
      alternateName: "Consent to treatment",
      mappingName: "Treatment consent",
      exportValue: "Yes",
      readOnly: false,
      required: false,
      supported: true,
    },
  );
});

test("fillPdfForm fills text, checkbox, radio, dropdown, and option-list values", async () => {
  const pdf = await createTestForm();
  const completed = await fillPdfForm(pdf, [
    { name: "patient.name", value: "Test Patient" },
    { name: "clinical.notes", value: "Follow-up appointment." },
    { name: "patient.consent", value: true },
    { name: "patient.sex", value: "Female" },
    { name: "patient.province", value: "ontario" },
    { name: "clinical.symptoms", value: ["Fatigue", "Pain"] },
  ]);

  assert.equal(completed.issues.length, 0);
  assert.equal(completed.filledFields.length, 6);

  const output = await PDFDocument.load(completed.pdfBytes);
  const form = output.getForm();
  assert.equal(form.getTextField("patient.name").getText(), "Test Patient");
  assert.equal(form.getTextField("clinical.notes").getText(), "Follow-up appointment.");
  assert.equal(form.getCheckBox("patient.consent").isChecked(), true);
  assert.equal(form.getRadioGroup("patient.sex").getSelected(), "Female");
  assert.deepEqual(form.getDropdown("patient.province").getSelected(), ["Ontario"]);
  assert.deepEqual(form.getOptionList("clinical.symptoms").getSelected(), ["Fatigue", "Pain"]);
});

test("fillPdfForm reports invalid and overlength values without silently truncating", async () => {
  const pdf = await createTestForm();
  const completed = await fillPdfForm(pdf, [
    { name: "patient.name", value: "x".repeat(41) },
    { name: "patient.province", value: "Alberta" },
    { name: "missing.field", value: "value" },
  ]);

  assert.equal(completed.filledFields.length, 0);
  assert.equal(completed.issues.length, 3);
  assert.match(completed.issues[0].message, /allows 40/i);
  assert.match(completed.issues[1].message, /dropdown options/i);
  assert.match(completed.issues[2].message, /no longer exists/i);
});

test("fillPdfForm can flatten completed fields", async () => {
  const pdf = await createTestForm();
  const completed = await fillPdfForm(
    pdf,
    [{ name: "patient.name", value: "Test Patient" }],
    { flatten: true },
  );
  const output = await PDFDocument.load(completed.pdfBytes);
  assert.equal(output.getForm().getFields().length, 0);
});

test("inspectPdfForm rejects PDFs without fillable fields", async () => {
  const document = await PDFDocument.create();
  document.addPage([300, 300]);
  const pdf = await document.save();

  await assert.rejects(
    () => inspectPdfForm(pdf),
    /no fillable AcroForm fields/i,
  );
});

async function incrementCatalogGeneration(pdf) {
  const document = await PDFDocument.load(pdf);
  const root = document.context.trailerInfo.Root;
  const text = Buffer.from(pdf).toString("latin1");
  const previousXref = Number([...text.matchAll(/startxref\s+(\d+)/g)].at(-1)[1]);
  const generation = root.generationNumber + 1;
  const prefix = Buffer.from("\n" + root.objectNumber + " " + generation
    + " obj\n" + document.catalog.toString() + "\nendobj\n");
  const offset = pdf.length + 1;
  const xrefOffset = pdf.length + prefix.length;
  const suffix = Buffer.from(
    "xref\n" + root.objectNumber + " 1\n"
    + String(offset).padStart(10, "0") + " "
    + String(generation).padStart(5, "0") + " n \n"
    + "trailer\n<< /Size " + (document.context.largestObjectNumber + 1)
    + " /Root " + root.objectNumber + " " + generation
    + " R /Prev " + previousXref + " >>\nstartxref\n"
    + xrefOffset + "\n%%EOF\n",
  );
  return new Uint8Array(Buffer.concat([Buffer.from(pdf), prefix, suffix]));
}

function assertClassicXrefOffsets(pdf) {
  const text = Buffer.from(pdf).toString("latin1");
  const offset = Number([...text.matchAll(/startxref\s+(\d+)/g)].at(-1)[1]);
  const lines = text.slice(offset).split(/\r?\n/).filter((line) => line.trim());
  assert.equal(lines.shift(), "xref");
  const seen = new Set();
  while (lines[0] !== "trailer") {
    const [first, count] = lines.shift().trim().split(/\s+/).map(Number);
    assert.ok(Number.isInteger(first) && Number.isInteger(count));
    for (let index = 0; index < count; index += 1) {
      const [position, generation, state] = lines.shift().trim().split(/\s+/);
      if (state !== "n") continue;
      const number = first + index;
      assert.equal(seen.has(number), false, "duplicate xref object number");
      seen.add(number);
      assert.ok(
        text.slice(Number(position)).startsWith(number + " " + Number(generation) + " obj"),
        "xref offset must identify the matching object and generation",
      );
    }
  }
}

for (const flatten of [false, true]) {
  test("incrementally updated PDFs export valid xref offsets; flatten=" + flatten, async () => {
    const pdf = await incrementCatalogGeneration(await createTestForm());
    const input = await PDFDocument.load(pdf);
    assert.equal(input.context.trailerInfo.Root.generationNumber, 1);
    const completed = await fillPdfForm(pdf, [
      { name: "patient.name", value: "Test Patient" },
      { name: "patient.consent", value: true },
    ], { flatten });
    assertClassicXrefOffsets(completed.pdfBytes);
    const output = await PDFDocument.load(completed.pdfBytes);
    assert.equal(output.getPageCount(), 1);
    assert.equal(output.getPages()[0].node.Parent().get(PDFName.of("Type")).toString(), "/Pages");
    if (flatten) {
      assert.equal(output.getForm().getFields().length, 0);
    } else {
      assert.equal(output.getForm().getFields().length, 6);
      assert.equal(output.getForm().getTextField("patient.name").getText(), "Test Patient");
      assert.equal(output.getForm().getCheckBox("patient.consent").isChecked(), true);
    }
  });
}

