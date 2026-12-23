// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Spoken words Wayward acts on without the pilot, by language: stop, pause,
 * resume, "that's all", yes and no, and the small words that shape when a
 * command is finished. English is always understood too (people say "stop"
 * and "okay" in every language, and wake.ts keeps its English rules); the
 * chosen language adds its own.
 *
 * Phrases are matched whole after `normalize` (lowercase, no accents or
 * punctuation) with spaces ignored, so "hör auf", "Hör auf!" and Chinese
 * written without spaces all compare the same way.
 *
 * Kept deliberately to short, unambiguous phrases: a control word acts at once
 * and without the pilot, so a phrase here must never also be a normal command.
 */

import { languageInfo, type LanguageInfo } from '@wayward/protocol';

export interface SpokenVocab {
  /** Stops the task now ("stop", "cancel"). */
  stop: string[];
  /** Pauses the task. */
  pause?: string[];
  /** Resumes a paused task. */
  resume?: string[];
  /** Ends a conversation: back to answering only to the name. */
  sleep?: string[];
  /** A whole reply that approves ("yes", "do it"). */
  yes: string[];
  /** A word that refuses when it appears in a reply. */
  no: string[];
  /** Said before the name ("hey"). */
  greet?: string[];
  /** Hesitation before the name ("uh"). */
  fillers?: string[];
  /** Openers that carry on the last command ("and then …"). */
  joiners?: string[];
  /** A command ending in one of these isn't finished ("email Dana that"). */
  dangling?: string[];
  /** Asked out loud before an action that needs a yes ("Shall I?"). */
  shallI: string;
}

/** English words live in wake.ts and wayward.ts as they always have; this adds only the question. */
const EN_SHALL_I = 'Shall I?';

/**
 * Other languages. `stop` and `yes`/`no` matter most: stop acts at once, and
 * a plain yes answers a confirm Wayward asked out loud.
 */
const VOCAB: Record<string, SpokenVocab> = {
  zh: {
    stop: ['停', '停止', '停下', '停下来', '别动', '取消', '算了', '住手', '停一下'],
    pause: ['暂停', '等一下', '等等', '稍等'],
    resume: ['继续', '接着来', '继续吧'],
    sleep: ['就这样', '没事了', '谢谢', '再见', '不用了'],
    yes: ['是', '是的', '好', '好的', '对', '可以', '行', '确认', '没问题', '做吧', '发吧', '嗯'],
    no: ['不', '不要', '别', '取消', '停', '算了', '不行'],
    greet: ['嘿', '你好', '喂', '哈喽'],
    fillers: ['嗯', '那个', '呃'],
    joiners: ['然后', '还有', '接着', '再'],
    shallI: '要我继续吗？',
  },
  yue: {
    stop: ['停', '停止', '停低', '唔好', '取消', '算啦', '停手'],
    pause: ['暂停', '等等', '等一阵'],
    resume: ['继续', '繼續'],
    sleep: ['得啦', '多谢', '多謝', '拜拜'],
    yes: ['系', '係', '好', '好呀', '得', '可以', '冇问题', '冇問題', '确认', '確認'],
    no: ['唔', '唔好', '唔要', '取消', '停'],
    greet: ['喂', '你好', '哈囉'],
    shallI: '要唔要繼續？',
  },
  hi: {
    stop: ['रुको', 'रुक जाओ', 'बंद करो', 'रद्द करो', 'स्टॉप', 'रहने दो', 'छोड़ो'],
    pause: ['ठहरो', 'एक मिनट', 'रुको ज़रा'],
    resume: ['जारी रखो', 'आगे बढ़ो', 'चलो आगे'],
    sleep: ['बस इतना ही', 'धन्यवाद', 'शुक्रिया', 'अलविदा'],
    yes: ['हाँ', 'हां', 'जी', 'जी हाँ', 'ठीक है', 'करो', 'कर दो', 'बिल्कुल', 'हाँ करो'],
    no: ['नहीं', 'ना', 'मत', 'रद्द', 'रुको'],
    greet: ['हे', 'अरे', 'नमस्ते'],
    joiners: ['और', 'फिर', 'उसके बाद'],
    shallI: 'क्या मैं करूँ?',
  },
  es: {
    stop: ['para', 'detente', 'alto', 'cancela', 'cancelar', 'basta', 'déjalo', 'olvídalo', 'stop'],
    pause: ['pausa', 'espera', 'un momento'],
    resume: ['continúa', 'sigue', 'adelante'],
    sleep: ['eso es todo', 'gracias', 'adiós', 'deja de escuchar'],
    yes: ['sí', 'si', 'vale', 'claro', 'hazlo', 'adelante', 'confirmo', 'de acuerdo', 'ok'],
    no: ['no', 'cancela', 'para', 'espera', 'detente'],
    greet: ['oye', 'hola', 'hey'],
    fillers: ['eh', 'este', 'pues'],
    joiners: ['y', 'y luego', 'luego', 'después', 'también'],
    dangling: ['y', 'o', 'pero', 'a', 'de', 'para', 'con', 'en', 'el', 'la', 'que', 'mi', 'un', 'una'],
    shallI: '¿Lo hago?',
  },
  fr: {
    stop: ['stop', 'arrête', 'arrêtez', 'annule', 'annuler', 'laisse tomber', 'halte', 'arrête ça'],
    pause: ['pause', 'attends', 'un instant', 'une seconde'],
    resume: ['continue', 'reprends', 'vas-y'],
    sleep: ["c'est tout", 'merci', 'au revoir', "arrête d'écouter"],
    yes: ['oui', 'ouais', "d'accord", 'vas-y', 'fais-le', 'ok', 'je confirme', 'bien sûr'],
    no: ['non', 'annule', 'arrête', 'attends', 'pas'],
    greet: ['hé', 'salut', 'bonjour', 'dis'],
    fillers: ['euh', 'bon', 'alors'],
    joiners: ['et', 'et puis', 'puis', 'ensuite', 'aussi'],
    dangling: ['et', 'ou', 'mais', 'à', 'de', 'pour', 'avec', 'dans', 'le', 'la', 'les', 'que', 'mon', 'un', 'une'],
    shallI: 'Je le fais ?',
  },
  ar: {
    stop: ['توقف', 'قف', 'ستوب', 'الغاء', 'إلغاء', 'الغ', 'كفى', 'خلاص', 'وقف'],
    pause: ['انتظر', 'لحظة', 'مهلا'],
    resume: ['استمر', 'تابع', 'كمل'],
    sleep: ['هذا كل شيء', 'شكرا', 'مع السلامة'],
    yes: ['نعم', 'أجل', 'ايوه', 'أيوه', 'حسنا', 'تمام', 'نفذ', 'موافق', 'طيب', 'اه'],
    no: ['لا', 'الغاء', 'إلغاء', 'توقف', 'انتظر'],
    greet: ['يا', 'مرحبا', 'هاي'],
    joiners: ['و', 'ثم', 'وبعدين', 'بعد ذلك'],
    shallI: 'هل أتابع؟',
  },
  pt: {
    stop: ['pare', 'para', 'parar', 'cancela', 'cancelar', 'chega', 'esquece', 'stop'],
    pause: ['pausa', 'espera', 'um momento'],
    resume: ['continua', 'continue', 'segue'],
    sleep: ['é só isso', 'obrigado', 'obrigada', 'tchau'],
    yes: ['sim', 'claro', 'pode', 'pode fazer', 'faça', 'faz', 'confirmo', 'ok', 'tá', 'beleza'],
    no: ['não', 'nao', 'cancela', 'pare', 'espera'],
    greet: ['ei', 'olá', 'oi', 'hey'],
    fillers: ['é', 'hum', 'então'],
    joiners: ['e', 'e depois', 'depois', 'também'],
    dangling: ['e', 'ou', 'mas', 'a', 'de', 'para', 'com', 'em', 'o', 'que', 'meu', 'um', 'uma'],
    shallI: 'Posso fazer?',
  },
  ru: {
    stop: ['стоп', 'стой', 'остановись', 'хватит', 'отмена', 'отмени', 'прекрати', 'забудь'],
    pause: ['пауза', 'подожди', 'секунду', 'минутку'],
    resume: ['продолжай', 'дальше', 'давай дальше'],
    sleep: ['это всё', 'это все', 'спасибо', 'пока', 'хватит слушать'],
    yes: ['да', 'ага', 'давай', 'конечно', 'делай', 'подтверждаю', 'хорошо', 'ок', 'окей'],
    no: ['нет', 'не', 'отмена', 'стоп', 'подожди'],
    greet: ['эй', 'привет', 'слушай'],
    fillers: ['эм', 'ну', 'так'],
    joiners: ['и', 'а потом', 'потом', 'затем', 'ещё', 'еще'],
    dangling: ['и', 'или', 'но', 'в', 'на', 'с', 'для', 'к', 'что', 'мой', 'моё'],
    shallI: 'Сделать?',
  },
  uk: {
    stop: ['стоп', 'стій', 'зупинись', 'досить', 'скасуй', 'скасувати', 'відміна', 'припини'],
    pause: ['пауза', 'зачекай', 'хвилинку'],
    resume: ['продовжуй', 'далі'],
    sleep: ['це все', 'дякую', 'бувай'],
    yes: ['так', 'ага', 'давай', 'звісно', 'роби', 'підтверджую', 'добре', 'ок'],
    no: ['ні', 'не', 'скасуй', 'стоп', 'зачекай'],
    greet: ['гей', 'привіт', 'слухай'],
    joiners: ['і', 'й', 'потім', 'а потім'],
    shallI: 'Зробити?',
  },
  bg: {
    stop: ['стоп', 'спри', 'спрете', 'откажи', 'отказ', 'стига'],
    pause: ['пауза', 'почакай', 'момент'],
    resume: ['продължи', 'продължавай'],
    sleep: ['това е всичко', 'благодаря', 'чао'],
    yes: ['да', 'добре', 'давай', 'разбира се', 'потвърждавам', 'ок'],
    no: ['не', 'откажи', 'стоп', 'почакай'],
    shallI: 'Да го направя ли?',
  },
  mk: {
    stop: ['стоп', 'запри', 'откажи', 'доста'],
    pause: ['пауза', 'почекај'],
    resume: ['продолжи'],
    sleep: ['тоа е се', 'благодарам', 'чао'],
    yes: ['да', 'добро', 'може', 'потврдувам', 'ок'],
    no: ['не', 'откажи', 'стоп'],
    shallI: 'Да продолжам?',
  },
  id: {
    stop: ['berhenti', 'stop', 'batal', 'batalkan', 'hentikan', 'sudah', 'cukup'],
    pause: ['jeda', 'tunggu', 'sebentar'],
    resume: ['lanjut', 'lanjutkan', 'teruskan'],
    sleep: ['itu saja', 'terima kasih', 'makasih', 'dah'],
    yes: ['ya', 'iya', 'oke', 'boleh', 'lakukan', 'silakan', 'setuju', 'betul'],
    no: ['tidak', 'nggak', 'gak', 'jangan', 'batal', 'tunggu'],
    greet: ['hai', 'halo', 'hei'],
    joiners: ['dan', 'lalu', 'terus', 'kemudian'],
    shallI: 'Lanjutkan?',
  },
  ms: {
    stop: ['berhenti', 'stop', 'batal', 'batalkan', 'hentikan', 'cukup'],
    pause: ['jeda', 'tunggu', 'sekejap'],
    resume: ['teruskan', 'sambung'],
    sleep: ['itu sahaja', 'terima kasih'],
    yes: ['ya', 'boleh', 'baik', 'okey', 'buat', 'setuju'],
    no: ['tidak', 'tak', 'jangan', 'batal', 'tunggu'],
    greet: ['hai', 'helo', 'hei'],
    shallI: 'Teruskan?',
  },
  de: {
    stop: ['stopp', 'stop', 'halt', 'aufhören', 'hör auf', 'abbrechen', 'brich ab', 'vergiss es', 'lass es'],
    pause: ['pause', 'warte', 'moment', 'warte mal', 'einen moment'],
    resume: ['weiter', 'mach weiter', 'fortsetzen', 'weitermachen'],
    sleep: ['das wars', 'das war alles', 'das ist alles', 'danke', 'tschüss', 'hör auf zuzuhören'],
    yes: ['ja', 'jawohl', 'genau', 'mach', 'mach es', 'mach das', 'los', 'okay', 'ok', 'bestätigen', 'klar', 'passt'],
    no: ['nein', 'nicht', 'abbrechen', 'stopp', 'warte', 'halt'],
    greet: ['hey', 'hallo', 'hi', 'he'],
    fillers: ['äh', 'ähm', 'also'],
    joiners: ['und', 'und dann', 'dann', 'danach', 'außerdem'],
    dangling: ['und', 'oder', 'aber', 'zu', 'der', 'die', 'das', 'ein', 'eine', 'mit', 'für', 'in', 'an', 'auf', 'von', 'mein', 'meine', 'dass'],
    shallI: 'Soll ich?',
  },
  nl: {
    stop: ['stop', 'stoppen', 'hou op', 'annuleer', 'annuleren', 'laat maar'],
    pause: ['pauze', 'wacht', 'momentje'],
    resume: ['ga door', 'verder', 'doorgaan'],
    sleep: ['dat is alles', 'dank je', 'bedankt', 'doei'],
    yes: ['ja', 'jawel', 'oké', 'ok', 'doe maar', 'doe het', 'prima', 'bevestig'],
    no: ['nee', 'niet', 'annuleer', 'stop', 'wacht'],
    greet: ['hé', 'hoi', 'hallo', 'hey'],
    joiners: ['en', 'en dan', 'daarna', 'ook'],
    shallI: 'Zal ik?',
  },
  ja: {
    stop: ['止めて', 'とめて', '止まって', 'ストップ', 'やめて', '中止', 'キャンセル', 'ストップして', 'もういい'],
    pause: ['一時停止', 'ちょっと待って', '待って', 'まって'],
    resume: ['続けて', 'つづけて', '再開'],
    sleep: ['以上', 'ありがとう', 'もう大丈夫', 'おしまい'],
    yes: ['はい', 'うん', 'ええ', 'いいよ', 'お願い', 'お願いします', 'どうぞ', 'オッケー', 'やって', 'そう'],
    no: ['いいえ', 'いや', 'だめ', 'ダメ', 'やめて', 'キャンセル', '待って'],
    greet: ['ねえ', 'ヘイ', 'おい', 'こんにちは'],
    fillers: ['えっと', 'あの', 'えー'],
    joiners: ['それから', 'あと', 'そして', 'それと'],
    shallI: '実行しますか？',
  },
  tr: {
    stop: ['dur', 'durdur', 'iptal', 'iptal et', 'vazgeç', 'yeter', 'stop', 'bırak'],
    pause: ['bekle', 'duraklat', 'bir saniye'],
    resume: ['devam', 'devam et'],
    sleep: ['bu kadar', 'teşekkürler', 'sağ ol', 'görüşürüz'],
    yes: ['evet', 'tamam', 'olur', 'yap', 'onaylıyorum', 'peki', 'tabii'],
    no: ['hayır', 'iptal', 'dur', 'bekle', 'yapma'],
    greet: ['hey', 'merhaba', 'selam'],
    joiners: ['ve', 'sonra', 'ondan sonra', 'ayrıca'],
    shallI: 'Yapayım mı?',
  },
  vi: {
    stop: ['dừng', 'dừng lại', 'ngừng', 'hủy', 'huỷ', 'thôi', 'stop'],
    pause: ['tạm dừng', 'chờ', 'đợi', 'đợi chút'],
    resume: ['tiếp tục', 'tiếp đi'],
    sleep: ['vậy thôi', 'cảm ơn', 'tạm biệt'],
    yes: ['có', 'vâng', 'dạ', 'ừ', 'được', 'đồng ý', 'làm đi', 'ok', 'ừm'],
    no: ['không', 'đừng', 'hủy', 'huỷ', 'dừng', 'chờ'],
    greet: ['này', 'chào', 'hey'],
    joiners: ['và', 'rồi', 'sau đó', 'xong'],
    shallI: 'Tôi làm nhé?',
  },
  ko: {
    stop: ['멈춰', '정지', '그만', '취소', '스톱', '중지', '그만해', '멈춰줘'],
    pause: ['잠깐', '일시정지', '잠깐만'],
    resume: ['계속', '계속해', '다시 시작'],
    sleep: ['됐어', '고마워', '감사합니다', '그게 다야'],
    yes: ['네', '예', '응', '좋아', '그래', '해줘', '확인', '오케이', '맞아'],
    no: ['아니', '아니요', '아니오', '하지 마', '취소', '잠깐'],
    greet: ['헤이', '야', '안녕'],
    joiners: ['그리고', '그다음', '그 다음에'],
    shallI: '진행할까요?',
  },
  fa: {
    stop: ['بس کن', 'توقف', 'وایسا', 'لغو', 'کنسل', 'بسه', 'استاپ'],
    pause: ['صبر کن', 'یک لحظه'],
    resume: ['ادامه', 'ادامه بده'],
    sleep: ['همین', 'ممنون', 'مرسی', 'خداحافظ'],
    yes: ['بله', 'آره', 'باشه', 'انجام بده', 'تایید', 'حتما'],
    no: ['نه', 'لغو', 'نکن', 'صبر کن'],
    greet: ['هی', 'سلام'],
    shallI: 'انجام بدم؟',
  },
  it: {
    stop: ['stop', 'fermati', 'ferma', 'basta', 'annulla', 'lascia stare', 'alt'],
    pause: ['pausa', 'aspetta', 'un attimo'],
    resume: ['continua', 'vai avanti', 'riprendi'],
    sleep: ['è tutto', 'grazie', 'ciao'],
    yes: ['sì', 'si', 'certo', 'va bene', 'fallo', 'ok', 'confermo', 'vai'],
    no: ['no', 'annulla', 'fermati', 'aspetta', 'non'],
    greet: ['ehi', 'ciao', 'hey'],
    fillers: ['ehm', 'allora'],
    joiners: ['e', 'e poi', 'poi', 'dopo', 'anche'],
    dangling: ['e', 'o', 'ma', 'a', 'di', 'per', 'con', 'in', 'il', 'la', 'che', 'mio', 'un', 'una'],
    shallI: 'Procedo?',
  },
  th: {
    stop: ['หยุด', 'หยุดก่อน', 'ยกเลิก', 'พอแล้ว', 'พอ', 'สต็อป'],
    pause: ['รอก่อน', 'เดี๋ยว', 'พักก่อน'],
    resume: ['ทำต่อ', 'ต่อเลย'],
    sleep: ['แค่นี้', 'ขอบคุณ', 'บาย'],
    yes: ['ใช่', 'ครับ', 'ค่ะ', 'ได้', 'โอเค', 'ตกลง', 'ทำเลย', 'เอา'],
    no: ['ไม่', 'ไม่เอา', 'ยกเลิก', 'หยุด', 'อย่า'],
    greet: ['เฮ้', 'สวัสดี'],
    shallI: 'ให้ทำเลยไหม',
  },
  pl: {
    stop: ['stop', 'stój', 'zatrzymaj', 'przestań', 'anuluj', 'dość', 'zostaw'],
    pause: ['pauza', 'czekaj', 'chwila', 'moment'],
    resume: ['kontynuuj', 'dalej', 'wznów'],
    sleep: ['to wszystko', 'dzięki', 'dziękuję', 'pa'],
    yes: ['tak', 'dobra', 'dobrze', 'zrób to', 'jasne', 'potwierdzam', 'ok', 'okej'],
    no: ['nie', 'anuluj', 'stop', 'czekaj'],
    greet: ['hej', 'cześć'],
    joiners: ['i', 'a potem', 'potem', 'też'],
    shallI: 'Zrobić to?',
  },
  fil: {
    stop: ['tigil', 'hinto', 'stop', 'tama na', 'kanselahin', 'cancel'],
    pause: ['sandali', 'teka', 'hintay'],
    resume: ['tuloy', 'ituloy', 'sige tuloy'],
    sleep: ['yun lang', 'salamat', 'paalam'],
    yes: ['oo', 'opo', 'sige', 'gawin mo', 'okay', 'ok', 'tama'],
    no: ['hindi', 'huwag', 'wag', 'cancel', 'teka'],
    greet: ['hoy', 'hi', 'hello'],
    shallI: 'Itutuloy ko ba?',
  },
  ro: {
    stop: ['stop', 'oprește', 'opreste', 'anulează', 'anuleaza', 'gata', 'lasă'],
    pause: ['pauză', 'pauza', 'așteaptă', 'asteapta', 'stai'],
    resume: ['continuă', 'continua', 'mai departe'],
    sleep: ['asta e tot', 'mulțumesc', 'multumesc', 'pa'],
    yes: ['da', 'sigur', 'bine', 'fă-o', 'confirm', 'ok', 'în regulă'],
    no: ['nu', 'anulează', 'anuleaza', 'stop', 'stai'],
    shallI: 'Să continui?',
  },
  el: {
    stop: ['σταμάτα', 'στοπ', 'ακύρωση', 'ακύρωσε', 'φτάνει', 'άσ το'],
    pause: ['παύση', 'περίμενε', 'μια στιγμή'],
    resume: ['συνέχισε', 'συνέχεια'],
    sleep: ['αυτά', 'ευχαριστώ', 'αντίο'],
    yes: ['ναι', 'εντάξει', 'κάν το', 'βεβαίως', 'επιβεβαιώνω', 'οκ'],
    no: ['όχι', 'ακύρωση', 'σταμάτα', 'περίμενε'],
    shallI: 'Να προχωρήσω;',
  },
  cs: {
    stop: ['stop', 'zastav', 'přestaň', 'zruš', 'zrušit', 'dost', 'nech to'],
    pause: ['pauza', 'počkej', 'moment'],
    resume: ['pokračuj', 'dál'],
    sleep: ['to je vše', 'díky', 'děkuji', 'ahoj'],
    yes: ['ano', 'jo', 'jasně', 'udělej to', 'dobře', 'potvrzuji', 'ok'],
    no: ['ne', 'zruš', 'stop', 'počkej'],
    shallI: 'Mám to udělat?',
  },
  sk: {
    stop: ['stop', 'zastav', 'prestaň', 'zruš', 'zrušiť', 'dosť'],
    pause: ['pauza', 'počkaj', 'moment'],
    resume: ['pokračuj', 'ďalej'],
    sleep: ['to je všetko', 'ďakujem', 'vďaka'],
    yes: ['áno', 'hej', 'jasné', 'urob to', 'dobre', 'potvrdzujem', 'ok'],
    no: ['nie', 'zruš', 'stop', 'počkaj'],
    shallI: 'Mám to urobiť?',
  },
  hu: {
    stop: ['stop', 'állj', 'állj meg', 'elég', 'mégse', 'töröld', 'hagyd'],
    pause: ['szünet', 'várj', 'egy pillanat'],
    resume: ['folytasd', 'tovább'],
    sleep: ['ennyi', 'köszönöm', 'köszi', 'szia'],
    yes: ['igen', 'jó', 'rendben', 'csináld', 'oké', 'persze', 'megerősítem'],
    no: ['nem', 'mégse', 'állj', 'várj'],
    shallI: 'Megcsináljam?',
  },
  sv: {
    stop: ['stopp', 'stop', 'sluta', 'avbryt', 'strunta i det'],
    pause: ['paus', 'vänta', 'ett ögonblick'],
    resume: ['fortsätt', 'kör vidare'],
    sleep: ['det var allt', 'tack', 'hej då'],
    yes: ['ja', 'japp', 'okej', 'ok', 'gör det', 'visst', 'bekräfta', 'kör'],
    no: ['nej', 'avbryt', 'stopp', 'vänta'],
    joiners: ['och', 'och sen', 'sedan', 'sen'],
    shallI: 'Ska jag?',
  },
  da: {
    stop: ['stop', 'hold op', 'afbryd', 'annuller', 'glem det'],
    pause: ['pause', 'vent', 'et øjeblik'],
    resume: ['fortsæt', 'kør videre'],
    sleep: ['det var det', 'tak', 'farvel'],
    yes: ['ja', 'jo', 'okay', 'ok', 'gør det', 'selvfølgelig', 'bekræft'],
    no: ['nej', 'afbryd', 'stop', 'vent'],
    joiners: ['og', 'og så', 'så', 'derefter'],
    shallI: 'Skal jeg?',
  },
  fi: {
    stop: ['seis', 'pysähdy', 'lopeta', 'peruuta', 'stop', 'anna olla'],
    pause: ['tauko', 'odota', 'hetki'],
    resume: ['jatka', 'jatketaan'],
    sleep: ['siinä kaikki', 'kiitos', 'moikka'],
    yes: ['kyllä', 'joo', 'juu', 'selvä', 'tee se', 'okei', 'vahvistan'],
    no: ['ei', 'peruuta', 'seis', 'odota'],
    shallI: 'Teenkö sen?',
  },
  hr: {
    stop: ['stop', 'stani', 'prestani', 'odustani', 'poništi', 'dosta'],
    pause: ['pauza', 'čekaj', 'trenutak'],
    resume: ['nastavi', 'dalje'],
    sleep: ['to je sve', 'hvala', 'bok'],
    yes: ['da', 'može', 'dobro', 'učini to', 'potvrđujem', 'ok'],
    no: ['ne', 'odustani', 'stop', 'čekaj'],
    shallI: 'Da nastavim?',
  },
  sl: {
    stop: ['stop', 'ustavi', 'nehaj', 'prekliči', 'dovolj'],
    pause: ['pavza', 'počakaj', 'trenutek'],
    resume: ['nadaljuj', 'naprej'],
    sleep: ['to je vse', 'hvala', 'adijo'],
    yes: ['ja', 'da', 'v redu', 'naredi', 'potrjujem', 'ok'],
    no: ['ne', 'prekliči', 'stop', 'počakaj'],
    shallI: 'Naj nadaljujem?',
  },
  lt: {
    stop: ['stop', 'sustok', 'liaukis', 'atšauk', 'atšaukti', 'gana'],
    pause: ['pauzė', 'palauk', 'akimirką'],
    resume: ['tęsk', 'toliau'],
    sleep: ['viskas', 'ačiū', 'iki'],
    yes: ['taip', 'gerai', 'daryk', 'patvirtinu', 'ok'],
    no: ['ne', 'atšauk', 'stop', 'palauk'],
    shallI: 'Ar tęsti?',
  },
  lv: {
    stop: ['stop', 'apstājies', 'beidz', 'atcelt', 'atcel', 'pietiek'],
    pause: ['pauze', 'pagaidi', 'mirkli'],
    resume: ['turpini', 'tālāk'],
    sleep: ['tas ir viss', 'paldies', 'atā'],
    yes: ['jā', 'labi', 'dari', 'apstiprinu', 'ok'],
    no: ['nē', 'atcel', 'stop', 'pagaidi'],
    shallI: 'Vai turpināt?',
  },
  et: {
    stop: ['stopp', 'stop', 'peatu', 'lõpeta', 'tühista', 'aitab'],
    pause: ['paus', 'oota', 'hetk'],
    resume: ['jätka', 'edasi'],
    sleep: ['see on kõik', 'aitäh', 'head aega'],
    yes: ['jah', 'jaa', 'hästi', 'tee ära', 'kinnitan', 'ok'],
    no: ['ei', 'tühista', 'stopp', 'oota'],
    shallI: 'Kas jätkan?',
  },
  mt: {
    stop: ['stop', 'ieqaf', 'waqqaf', 'ikkanċella', 'biżżejjed'],
    pause: ['stenna', 'mument'],
    resume: ['kompli'],
    sleep: ["dak kollox", 'grazzi', 'saħħa'],
    yes: ['iva', 'ok', 'tajjeb', 'agħmel', 'nikkonferma'],
    no: ['le', 'ikkanċella', 'stop', 'stenna'],
    shallI: 'Nkompli?',
  },
};

/** Lowercase, without accents, Arabic vowel marks, punctuation or spaces' meaning. */
export function normalize(word: string): string {
  return word
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]/gu, '');
}

/** Scripts written without spaces between words: split them with the system's word segmenter. */
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

export interface SpokenWord {
  raw: string;
  norm: string;
  /** Offset in the text just after this word. */
  end: number;
}

let segmenter: Intl.Segmenter | null = null;

/**
 * The words of a transcript. Space-separated text splits on spaces (as
 * before); Chinese, Japanese and Thai go through Intl.Segmenter.
 */
export function spokenWords(text: string): SpokenWord[] {
  const out: SpokenWord[] = [];
  if (NO_SPACES.test(text)) {
    segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' });
    for (const s of segmenter.segment(text)) {
      if (!s.isWordLike) continue;
      const norm = normalize(s.segment);
      if (norm) out.push({ raw: s.segment, norm, end: s.index + s.segment.length });
    }
    return out;
  }
  const re = /\S+/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const norm = normalize(m[0]);
    if (norm) out.push({ raw: m[0], norm, end: m.index + m[0].length });
  }
  return out;
}

/** A phrase as compared: normalized words, spaces dropped. */
export function compact(text: string): string {
  return spokenWords(text)
    .map((w) => w.norm)
    .join('');
}

interface Active {
  info: LanguageInfo;
  vocab: SpokenVocab;
  sets: Record<'stop' | 'pause' | 'resume' | 'sleep' | 'yes' | 'no', Set<string>>;
  words: Record<'greet' | 'fillers' | 'joiners' | 'dangling' | 'no', Set<string>>;
}

function build(code: string): Active {
  const info = languageInfo(code) ?? languageInfo('en')!;
  const vocab: SpokenVocab = VOCAB[info.code] ?? { stop: [], yes: [], no: [], shallI: EN_SHALL_I };
  const phrases = (key: 'stop' | 'pause' | 'resume' | 'sleep' | 'yes' | 'no') => new Set((vocab[key] ?? []).map(compact).filter(Boolean));
  const single = (list: string[] | undefined) => new Set((list ?? []).map(normalize).filter(Boolean));
  return {
    info,
    vocab,
    sets: { stop: phrases('stop'), pause: phrases('pause'), resume: phrases('resume'), sleep: phrases('sleep'), yes: phrases('yes'), no: phrases('no') },
    words: {
      greet: single(vocab.greet),
      fillers: single(vocab.fillers),
      joiners: single(vocab.joiners),
      dangling: single(vocab.dangling),
      // Single-word refusals, matched inside a longer reply ("nein, warte").
      no: single(vocab.no.filter((w) => !/\s/.test(w))),
    },
  };
}

let active: Active = build('en');

/** The language spoken to Wayward (a LANGUAGES code); English when unknown. */
export function setSpokenLanguage(code: string): void {
  if (code !== active.info.code) active = build(code);
}

export function spokenLanguage(): LanguageInfo {
  return active.info;
}

/** The chosen language's own words; English is understood as well, by wake.ts's and wayward.ts's own lists. */
export function spoken(): Active {
  return active;
}

/** A language's vocabulary (undefined for English), for tests. */
export function vocabFor(code: string): SpokenVocab | undefined {
  return VOCAB[code];
}

/** Languages with their own vocabulary (every LANGUAGES entry should have one). */
export const VOCAB_CODES: readonly string[] = Object.keys(VOCAB);

/**
 * The words that may stand for the wake word: the name itself, and for the
 * default "Wayward" how the chosen language may write it ("ウェイワード").
 */
export function nameVariants(wakeWord: string): string[] {
  const out = [wakeWord];
  if (normalize(wakeWord) === 'wayward' || /^(hey|hi|ok|okay) wayward$/i.test(wakeWord.trim())) out.push(...(active.info.wayward ?? []));
  return out;
}
