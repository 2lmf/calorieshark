// ==========================================
// CALORIESHARK - GOOGLE APPS SCRIPT BACKEND
// ==========================================

const SHEET_NAME_USERS = "Korisnici";
const SHEET_NAME_LOGS = "Dnevnik Unosa";

// Setup initial sheets if they don't exist
function setupSheets() {
  const ss = SpreadsheetApp.openById("1xTr_ZfsZCpNEqahUwW0TxjFgI-guXPUQfePj-lRV1AI");
  
  // Setup Logs Sheet
  let logSheet = ss.getSheetByName(SHEET_NAME_LOGS);
  if (!logSheet) {
    logSheet = ss.insertSheet(SHEET_NAME_LOGS);
    logSheet.appendRow(["ID", "Timestamp", "Datum", "User Info", "Meal Data (JSON)", "Ukupno Kcal", "Carbs", "Protein", "Fat"]);
    logSheet.setFrozenRows(1);
    logSheet.getRange(1, 1, 1, logSheet.getLastColumn()).setFontWeight("bold");
  }
  
  return "Postavljanje baze uspješno. Možeš nastaviti na sljedeći korak!";
}

// Global Headers for CORS
function buildHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json"
  };
}

// Handle CORS Preflight Options
function doOptions(e) {
  return ContentService.createTextOutput("")
    .setMimeType(ContentService.MimeType.JSON)
    .setHeaders(buildHeaders());
}

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    const action = data.action;

    if (action === "analyzeMeal" || action === "analyzeImage") {
      // Server-side dnevni limit (ne može se zaobići brisanjem localStorage-a u pregledniku)
      checkQuota_(data.username || "Gost");

      const result = analyzeWithGemini({
        imageBase64: data.imageBase64,
        textDescription: data.textDescription,
        language: data.language || "hr"
      });
      return ContentService.createTextOutput(JSON.stringify({ status: "success", data: result }))
        .setMimeType(ContentService.MimeType.JSON);
    }
    
    if (action === "saveMeal") {
      const result = saveMealLog(data.mealData, data.userInfo, data.username);
      return ContentService.createTextOutput(JSON.stringify({ status: "success", ...result }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (action === "deleteMeal") {
      const result = deleteMealLog(data.id, data.username);
      return ContentService.createTextOutput(JSON.stringify({ status: "success", deleted: result }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (action === "getHistory") {
      const result = getMealHistory(data.username);
      return ContentService.createTextOutput(JSON.stringify({ status: "success", data: result }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    throw new Error("Nepoznata akcija: " + action);

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({ status: "error", message: error.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ==========================================
// SERVER-SIDE DNEVNI LIMIT AI ANALIZA
// ==========================================
// Ovo je prava zaštita zajedničke Gemini kvote - "vision energy" u pregledniku
// se može zaobići brisanjem localStorage-a ili novim usernameom.
const QUOTA_PER_USER_DAY = 40;   // koliko AI analiza jedan korisnik smije dnevno
const QUOTA_GLOBAL_DAY   = 1200; // ukupni dnevni strop za sve korisnike

function checkQuota_(username) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(5000);
  } catch (e) {
    // Ako ne dobijemo lock, radije pustimo zahtjev nego da blokiramo korisnika
    return;
  }

  try {
    const props = PropertiesService.getScriptProperties();
    const day = Utilities.formatDate(new Date(), "Europe/Zagreb", "yyyy-MM-dd");

    const gKey = "q_g_" + day;
    const gCount = Number(props.getProperty(gKey) || 0);
    if (gCount >= QUOTA_GLOBAL_DAY) {
      throw new Error("QUOTA_GLOBAL: dnevna AI kvota za sve korisnike je potrošena.");
    }

    const uKey = "q_" + day + "_" + String(username).toLowerCase().substring(0, 40);
    const uCount = Number(props.getProperty(uKey) || 0);
    if (uCount >= QUOTA_PER_USER_DAY) {
      throw new Error("QUOTA_USER: potrošen je dnevni limit AI analiza za ovog korisnika.");
    }

    props.setProperty(gKey, String(gCount + 1));
    props.setProperty(uKey, String(uCount + 1));

    // Povremeno počisti ključeve od prethodnih dana da se Properties ne napuni
    if (Math.random() < 0.03) {
      const all = props.getProperties();
      Object.keys(all).forEach(function (k) {
        if (k.indexOf("q_") === 0 && k.indexOf(day) === -1) props.deleteProperty(k);
      });
    }
  } finally {
    lock.releaseLock();
  }
}

// ==========================================
// GEMINI API INTEGRACIJA (VISION & TEXT)
// ==========================================
function analyzeWithGemini(params) {
  const nameRule = (params.language === "en")
    ? 'Item names (the "name" field) MUST be written in ENGLISH.'
    : 'Imena namirnica (polje "name") MORAJU biti napisana na HRVATSKOM jeziku (npr. "Pileća prsa", "Sir", "Kruh").';

  const systemInstruction = `
    Ti si stručni nutricionist i asistent za praćenje unosa kalorija po imenu CalorieShark.
    Zadatak ti je analizirati sliku obroka, tekstualni opis obroka, ILI restoranski meni (jelovnik slikan kamerom) i prepoznati sve namirnice i jela.
    Ako korisnik uslika JELOVNIK (restoranski meni) ili tekstualno navede cijelo kompleksno jelo (npr. 'Burger s pomfrijem i cola'), moraš to jelo razbiti na logične komponente (Meso, Pecivo, Krompir, Umak) ili ga tretirati kao gotovo restoransko jelo, dajući najbolju stručnu procjenu prosječne restoranske gramaže za takvu porciju.
    ${nameRule}
    Ako ne postoji poznata riječ na traženom jeziku, koristi englesku riječ uz kratko pojašnjenje u zagradi.

    PREPOZNAVANJE NEUSPJEHA (vrlo važno):
    Ako slika NE sadrži prepoznatljivu hranu ili piće (npr. prazan tanjur, osoba, tekst, dokument, ekran, previše mutna ili tamna slika), vrati TOČNO ovo i ništa drugo:
    {"items": []}

    Za SVAKU stavku OBAVEZNO dodaj polje "confidence" s jednom od vrijednosti:
    - "high"   = namirnica je jasno prepoznata i procjena gramaže je pouzdana
    - "medium" = namirnica je prepoznata, ali je gramaža gruba procjena
    - "low"    = mutna slika, izmiješana hrana, skriveni sastojci ili čisto nagađanje

    MORAŠ vratiti isključivo strogi, validni JSON, bez markdown blokova i bez dodatnog teksta.
    Format:
    {
      "items": [
        {
          "name": "Ime namirnice",
          "estimatedWeightG": broj (najbolja procjena mase na slici ILI pretvorba iz teksta),
          "kcalPer100g": broj,
          "confidence": "high" | "medium" | "low",
          "macrosPer100g": { "carbs": broj, "protein": broj, "fat": broj }
        }
      ]
    }
  `;

  let parts = [{ text: systemInstruction }];

  if (params.imageBase64) {
    const cleanBase64 = params.imageBase64.replace(/^data:image\/(png|jpeg|webp);base64,/, "");
    parts.push({ inlineData: { mimeType: "image/jpeg", data: cleanBase64 } });
  }

  if (params.textDescription) {
    parts.push({ text: "Korisnikov opis obroka: " + params.textDescription });
  }

  const requestBody = {
    contents: [{ parts: parts }],
    generationConfig: {
      temperature: 0.0,
      responseMimeType: "application/json" // Nativno tjera model da vrati JSON
    }
  };

  // Prvi pokušaj; ako JSON dođe neispravan, jedan "repair" pokušaj s oštrijom uputom
  try {
    return callGemini_(requestBody);
  } catch (e1) {
    if (String(e1).indexOf("AI_BADJSON") === -1) throw e1;
    requestBody.contents[0].parts.push({
      text: "PODSJETNIK: Vrati ISKLJUČIVO čisti, validan JSON objekt kako je opisano. Bez markdowna, bez komentara, bez ičega izvan JSON-a."
    });
    return callGemini_(requestBody);
  }
}

// Jedan poziv na Gemini + robusna obrada odgovora
function callGemini_(requestBody) {
  const apiKey = PropertiesService.getScriptProperties().getProperty("GEMINI_API_KEY");
  if (!apiKey) throw new Error("Nedostaje GEMINI_API_KEY u Script Properties.");

  const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + apiKey;

  const response = UrlFetchApp.fetch(url, {
    method: "POST",
    contentType: "application/json",
    payload: JSON.stringify(requestBody),
    muteHttpExceptions: true
  });

  const code = response.getResponseCode();
  const raw = response.getContentText();

  let responseData;
  try {
    responseData = JSON.parse(raw);
  } catch (e) {
    throw new Error("AI_EMPTY: neispravan odgovor servera (HTTP " + code + ")");
  }

  if (code === 429) throw new Error("QUOTA_GEMINI: Gemini kvota je trenutno potrošena.");
  if (code !== 200 || responseData.error) {
    throw new Error("Gemini API Error: " + JSON.stringify(responseData.error || ("HTTP " + code)));
  }

  return extractGeminiJson_(responseData);
}

// Sigurno izvuci JSON iz Gemini odgovora (hvata safety-block, prazan candidate, markdown omot)
function extractGeminiJson_(responseData) {
  if (responseData.promptFeedback && responseData.promptFeedback.blockReason) {
    throw new Error("AI_BLOCKED: " + responseData.promptFeedback.blockReason);
  }

  const cand = responseData.candidates && responseData.candidates[0];
  if (!cand) throw new Error("AI_EMPTY: nema kandidata u odgovoru");

  if (cand.finishReason === "SAFETY" || cand.finishReason === "RECITATION" || cand.finishReason === "PROHIBITED_CONTENT") {
    throw new Error("AI_BLOCKED: " + cand.finishReason);
  }

  let text = "";
  if (cand.content && cand.content.parts && cand.content.parts.length) {
    text = cand.content.parts.map(function (p) { return p.text || ""; }).join("");
  }
  text = String(text).replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (!text) throw new Error("AI_EMPTY: prazan tekst u odgovoru");

  try {
    return JSON.parse(text);
  } catch (e) {
    // Repair: uzmi sve od prvog "{" do zadnjeg "}"
    const s = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (s !== -1 && end !== -1 && end > s) {
      try {
        return JSON.parse(text.substring(s, end + 1));
      } catch (e2) { /* padamo na grešku ispod */ }
    }
    throw new Error("AI_BADJSON: " + text.substring(0, 120));
  }
}

// ==========================================
// SPREMANJE U GOOGLE SHEETS BAZU
// ==========================================
function saveMealLog(mealData, userInfo, username) {
  const ss = SpreadsheetApp.openById("1xTr_ZfsZCpNEqahUwW0TxjFgI-guXPUQfePj-lRV1AI");
  let logSheet = ss.getSheetByName(SHEET_NAME_LOGS);
  
  if (!logSheet) {
    throw new Error(`Natpis '${SHEET_NAME_LOGS}' nije pronađen u Google Sheetu. Pokreni setupSheets() funkciju prvo.`);
  }

  const timestamp = new Date();
  const datum = Utilities.formatDate(timestamp, Session.getScriptTimeZone() || "Europe/Zagreb", "dd.MM.yyyy");
  const uniqueId = "M-" + timestamp.getTime();
  
  const userIdentifier = username || "Gost";

  // ["ID", "Timestamp", "Datum", "Username", "User Info", "Meal Data (JSON)", "Ukupno Kcal", "Carbs", "Protein", "Fat"]
  logSheet.appendRow([
    uniqueId,
    timestamp,
    datum,
    userIdentifier,
    JSON.stringify(userInfo),
    JSON.stringify(mealData.items),
    parseFloat(mealData.totals.kcal).toFixed(1),
    parseFloat(mealData.totals.carbs).toFixed(1),
    parseFloat(mealData.totals.protein).toFixed(1),
    parseFloat(mealData.totals.fat).toFixed(1)
  ]);

  return { insertedId: uniqueId, timestamp: timestamp };
}

// ==========================================
// DOHVAĆANJE POVIJESTI IZ TABLICE (CLOUD SYNC)
// ==========================================
function getMealHistory(username) {
  if (!username) return [];

  const ss = SpreadsheetApp.openById("1xTr_ZfsZCpNEqahUwW0TxjFgI-guXPUQfePj-lRV1AI");
  const logSheet = ss.getSheetByName(SHEET_NAME_LOGS);
  if (!logSheet) return [];

  const lastRow = logSheet.getLastRow();
  if (lastRow < 2) return []; // Samo header

  // Uzimamo sve podatke u memoriju (brže od čitanja red po red)
  // Stupci: 1:ID, 2:Timestamp, 3:Datum, 4:Username, 5:UserInfo, 6:MealJSON, 7:Kcal, 8:C, 9:P, 10:F
  const data = logSheet.getRange(2, 1, lastRow - 1, 10).getValues();
  
  let userMeals = [];

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const rowUsername = row[3]; // Stupac D
    
    // Usporedi username
    if (String(rowUsername).toLowerCase() === String(username).toLowerCase()) {
      try {
        const timeObj = new Date(row[1]); // Timestamp
        const formattedTime = Utilities.formatDate(timeObj, Session.getScriptTimeZone() || "Europe/Zagreb", "HH:mm");
        const formattedDate = row[2]; // Datum

        userMeals.push({
          id: row[0],
          date: formattedDate,
          time: formattedTime,
          timestamp: timeObj.getTime(),
          items: JSON.parse(row[5]), // Meal Data (JSON)
          totals: {
            kcal: parseFloat(row[6]),
            carbs: parseFloat(row[7]),
            protein: parseFloat(row[8]),
            fat: parseFloat(row[9])
          }
        });
      } catch(e) {
        // Preskoči red ako je JSON korumpiran
        continue;
      }
    }
  }

  // Sortiramo od najnovijeg prema najstarijem
  userMeals.sort((a, b) => b.timestamp - a.timestamp);
  
  return userMeals;
}

// ==========================================
// BRISANJE OBROKA IZ BAZE
// ==========================================
function deleteMealLog(id, username) {
  if (!id || !username) return false;

  const ss = SpreadsheetApp.openById("1xTr_ZfsZCpNEqahUwW0TxjFgI-guXPUQfePj-lRV1AI");
  const logSheet = ss.getSheetByName(SHEET_NAME_LOGS);
  if (!logSheet) return false;

  const data = logSheet.getDataRange().getValues();
  
  // Idemo od zadnjeg prema prvom (jer je obrok najvjerojatnije pri dnu)
  for (let i = data.length - 1; i >= 1; i--) {
    const rowId = data[i][0]; // Stupac A (ID)
    const rowUser = data[i][3]; // Stupac D (Username)

    if (rowId === id && String(rowUser).toLowerCase() === String(username).toLowerCase()) {
      logSheet.deleteRow(i + 1); // +1 jer array kreće od 0, a redovi u Sheetu od 1
      return true;
    }
  }
  
  return false;
}
