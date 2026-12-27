export interface SpeechLanguageOption {
  code: string;
  label: string;
}

export const SPEECH_LANGUAGES: SpeechLanguageOption[] = [
  { code: "auto", label: "Auto-detect (Multilingual / Hinglish)" },
  { code: "en", label: "English (en)" },
  { code: "hi", label: "Hindi / Hinglish (hi)" },
  { code: "ta", label: "Tamil (ta)" },
  { code: "te", label: "Telugu (te)" },
  { code: "kn", label: "Kannada (kn)" },
  { code: "mr", label: "Marathi (mr)" },
  { code: "bn", label: "Bengali (bn)" },
  { code: "gu", label: "Gujarati (gu)" },
  { code: "pa", label: "Punjabi (pa)" },
  { code: "ml", label: "Malayalam (ml)" },
  { code: "ur", label: "Urdu (ur)" },
];
