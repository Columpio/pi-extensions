"""Systematic Russian TTS front-end for Silero (its ru model strips digits and Latin).

Pipeline, no word-list heuristics:
  * numbers/units/roman/currency/percent/dates/case agreement -> ru-normalizr library
  * English tokens  -> espeak-ng IPA (phonemizer) -> phoneme-to-Cyrillic adaptation rules
  * stress/ё/homographs -> RUAccent context model (emits '+' marks Silero understands)
The only hand rule is structural: "N с" -> "N секунда" (libraries avoid the seconds
abbreviation because of the preposition "с"; the library then does all grammar).
Closed inventories only: phonemes and structural regexes.
"""
import os, re
from functools import lru_cache

# --- espeak-ng (bundled DLL, no system install) ---
import espeakng_loader
os.environ.setdefault("PHONEMIZER_ESPEAK_LIBRARY", espeakng_loader.get_library_path())
os.environ.setdefault("ESPEAK_DATA_PATH", espeakng_loader.get_data_path())
from phonemizer import phonemize

# --- IPA -> Cyrillic adaptation (phoneme inventory, longest first) ---
IPA_MAP = [
    ("tʃ", "ч"), ("dʒ", "дж"), ("eɪ", "ей"), ("aɪ", "ай"), ("ɔɪ", "ой"),
    ("aʊ", "ау"), ("oʊ", "оу"), ("əʊ", "оу"), ("ɪə", "иа"), ("ɛə", "еа"),
    ("ʊə", "уа"), ("ɜː", "ё"), ("ɝ", "ёр"), ("ɜ", "е"), ("əː", "ё"),
    ("æ", "а"), ("ɑː", "а"), ("ɑ", "а"), ("ɔː", "о"), ("ɔ", "о"), ("ʌ", "а"),
    ("ɪ", "и"), ("iː", "и"), ("i", "и"), ("ʊ", "у"), ("uː", "у"), ("u", "у"),
    ("ɛ", "е"), ("e", "е"), ("ə", "а"), ("ɚ", "ар"), ("ɨ", "и"), ("ʉ", "у"),
    ("ɯ", "ы"), ("ɤ", "о"), ("ɵ", "о"), ("ɘ", "е"), ("ᵻ", "и"), ("ɐ", "а"), ("ɒ", "о"),
    ("θ", "т"), ("ð", "з"), ("ʃ", "ш"), ("ʒ", "ж"), ("ŋ", "нг"), ("ɹ", "р"),
    ("ɾ", "р"), ("ʍ", "в"), ("ɫ", "л"), ("ʔ", ""), ("ː", ""), (".", ""),
    ("p", "п"), ("b", "б"), ("t", "т"), ("d", "д"), ("k", "к"), ("g", "г"), ("ɡ", "г"),
    ("f", "ф"), ("v", "в"), ("s", "с"), ("z", "з"), ("h", "х"), ("m", "м"),
    ("n", "н"), ("l", "л"), ("r", "р"), ("j", "й"), ("w", "в"),
]
VOWELS = set("аеёиоуыэюя")
_PUNCT = ".,;:!?()[]{}\"'«»—–…-"

# Russian final devoicing: voiced consonants devoice at word end
DEVOICE = {"з": "с", "д": "т", "б": "п", "в": "ф", "г": "к", "ж": "ш"}

def _ipa_to_cyr(ipa: str) -> str:
    out, i, stressed = [], 0, False
    while i < len(ipa):
        c = ipa[i]
        if c in "ˈˌ":
            stressed = c == "ˈ"
            i += 1
            continue
        for src, dst in IPA_MAP:
            if ipa.startswith(src, i):
                if dst and dst[0] in VOWELS and stressed:
                    out.append("+" + dst)
                    stressed = False
                else:
                    out.append(dst)
                i += len(src)
                break
        else:
            i += 1
    s = "".join(out)
    if s.endswith("дж"):      # affricate devoices as a whole: judge -> джудж -> джуч
        s = s[:-2] + "ч"
    elif s and s[-1] in DEVOICE:
        s = s[:-1] + DEVOICE[s[-1]]
    return s

@lru_cache(maxsize=4096)
def translit_word(word: str) -> str:
    # acronyms are spelled letter by letter
    if word.isupper() and len(word) > 1 and word.isalpha():
        return " ".join(translit_word(c) for c in word)
    ipa = phonemize(word, language="en-us", backend="espeak", strip=True, with_stress=True)
    return _ipa_to_cyr(ipa) or word

def _latin_token(m):
    tok = m.group(0)
    pieces = re.split(r"([/\\._:\-]+)", tok)
    if len(pieces) == 1:
        return translit_word(tok)
    out = []
    for i, p in enumerate(pieces):
        if not p: continue
        if re.fullmatch(r"[/\\._:\-]+", p):
            if p == "." and i == len(pieces) - 2 and not pieces[-1]:
                out.append(".")   # sentence-final dot keeps the sentence boundary
            else:
                out.append(", " if any(c in "/\\._:" for c in p) else " ")
        else:
            out.append(translit_word(p))
    spoken = "".join(out).strip()
    return spoken + (" " if tok[-1] in "/\\._:-" else "")

# --- ru-normalizr: numbers, units, roman, currency, percent, dates, case agreement ---
_norm = None
def normalizer():
    global _norm
    if _norm is None:
        from ru_normalizr import Normalizer, NormalizeOptions
        # latinization is ours (espeak IPA with stress); caps are spelled by translit_word
        _norm = Normalizer(NormalizeOptions(enable_latinization=False,
                                            enable_caps_normalization=False))
    return _norm

# --- RUAccent: stress, ё, homographs (context model) ---
_accent = None
def accentizer():
    global _accent
    if _accent is None:
        # ORT's default thread pool spins on EVERY core after each inference and starves
        # torch's synthesis threads: the next apply_tts cost ~4s instead of ~0.7s. Two
        # quiet threads keep the accentor just as fast and leave the CPU to silero.
        import onnxruntime as ort
        from ruaccent import accent_model, omograph_model, token_classifier
        def _quiet_session(model_path, device="CPU"):
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 2
            opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
            return ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
        for m in (accent_model, omograph_model, token_classifier):
            m.create_session = _quiet_session
        from ruaccent import RUAccent
        _accent = RUAccent()
        _accent.load(omograph_model_size="turbo3.1", use_dictionary=True, device="CPU",
                     workdir=os.path.join(os.path.dirname(__file__), ".models"))
    return _accent

def warmup():
    normalizer(); accentizer(); translit_word("warmup")

def normalize(text: str) -> str:
    t = text
    # markdown: strip emphasis, keep newlines (case boundary) and comparison signs
    t = re.sub(r"\[\^[^\]]+\]", " ", t)
    t = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"(?<=\d)\*(?=\d)", "\x00", t)         # multiplication: the library speaks it
    t = re.sub(r"(?<=[^\W_])_(?=[^\W_])", "\x01", t)  # identifier underscore, not markdown
    t = re.sub(r"[*_`#]+", " ", t)
    t = t.replace("\x00", "*").replace("\x01", "_")
    t = re.sub(r"https?://\S+", "", t)
    t = re.sub(r"\s*[\(\[]\s*", ", ", t)          # parenthetical -> comma pauses
    t = re.sub(r"\s*[\)\]]\s*", ", ", t)
    # slashes before the library (its preprocess would eat them):
    t = re.sub(r"(?<=\S)/(?=\S)", ", ", t)         # between words: a pause (субагент/форк)
    t = re.sub(r"\s*/\s*", " ", t)                 # detached slash (/speak): no pause
    # path/identifier tokens now (the library mangles dotted names); pure words later,
    # so the roman stage still sees XIV and the pronoun I
    t = re.sub(r"[A-Za-z][A-Za-z0-9]*[/\\._:\-][A-Za-z0-9/\\._:\-]*", _latin_token, t)
    # ALL-CAPS words are acronyms (spell them out), not roman numerals: the library reads
    # CLI as C+L+I=151. Only words carrying X stay roman (XIV, XIX, XX) — the user's rule.
    t = re.sub(r"\b[A-Z]{2,}\b", lambda m: m.group(0) if "X" in m.group(0) else translit_word(m.group(0)), t)
    # a plus between words is spoken ("сервера + синтез"); stress marks have no spaces around +
    t = re.sub(r"(?<=\S)\s+\+\s+(?=\S)", " плюс ", t)
    t = re.sub(r"(?<=\d),(?=\d{3}\b)", "", t)      # thousands separator: 1,000 -> 1000
    # the seconds gap: substitute the full noun, the library does all grammar
    t = re.sub(r"(?<![.,\d])\b(\d+(?:[.,]\d+)?)\s*с\b", r"\1 секунда", t)
    t = normalizer().normalize(t)
    # remaining Latin = English words/acronyms -> espeak IPA -> Cyrillic + stress
    t = re.sub(r"[A-Za-z][A-Za-z0-9/\\._:\-]*", _latin_token, t)
    # comparison symbols the library doesn't speak
    t = t.replace("≈", " примерно равно ").replace("≠", " не равно ")
    t = t.replace("≤", " меньше или равно ").replace("≥", " больше или равно ")
    t = t.replace("=", " равно ").replace("<", " меньше ").replace(">", " больше ").replace("&", " и ")
    # dashes, arrows, ellipsis are syntax pauses, not words
    t = re.sub(r"\s*(?:[—–]|→|->|=>|…)\s*", ", ", t)
    # line breaks are paragraph/bullet boundaries: a sentence pause unless the line
    # already ends with terminal punctuation
    t = re.sub(r"(?<![.!?;:])\s*\n\s*", ". ", t)
    t = re.sub(r"\s*\n\s*", " ", t)
    t = re.sub(r"\s+,", ",", t)
    t = re.sub(r",\s*,", ",", t)
    t = re.sub(r"^[\s,]+", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    # RUAccent runs over the whole text (full homograph context); espeak stresses are
    # collected first, stripped for the pass, then restored — dictionary priority kept
    acc = accentizer()
    espeak_forms = {}
    def _collect(m):
        w = m.group(0)
        bare = w.strip(_PUNCT).replace("+", "").lower()
        if not bare:
            return w
        espeak_forms[bare] = acc.accents.get(bare, w.strip(_PUNCT))
        lead = w[:len(w) - len(w.lstrip(_PUNCT))]
        trail = w[len(w.rstrip(_PUNCT)):]
        return lead + bare + trail
    t = re.sub(r"\S*\+\S*", _collect, t)
    t = acc.process_all(t)
    def _restore(m):
        w = m.group(0)
        form = espeak_forms.get(w.strip(_PUNCT).replace("+", "").lower())
        if form is None:
            return w
        lead = w[:len(w) - len(w.lstrip(_PUNCT))]
        trail = w[len(w.rstrip(_PUNCT)):]
        return lead + form + trail
    return re.sub(r"\S+", _restore, t)
