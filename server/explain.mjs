// "Why this offer?" in the merchant's language. Built only from the numbers the AI used, so it can't invent any.
const n = v => '₹' + Math.round(v).toLocaleString('en-IN');
const T = {
  en: {
    cushion: (f, a, fee) => `Your sales are ${f.drop}% lower than expected. ${n(a)} is ready to pay wages and suppliers. Fee ${n(fee)}.`,
    supplier: (f, a, fee) => `Your supplier bill will be about ${n(f.bill)}, but your balance about ${n(f.avail)}. ${n(a)} is ready for the gap. Fee ${n(fee)}.`,
    restock: (f, a, fee) => `${f.event}: your sales usually rise about ${f.lift}%. ${n(a)} is ready to buy stock early. Fee ${n(fee)}.`,
    grow: (f, a) => `When your first khata is cleared, ${n(a)} opens up to grow your shop.`,
  },
  hi: {
    cushion: (f, a, fee) => `बिक्री उम्मीद से ${f.drop}% कम है। मज़दूरी और सप्लायर के लिए ${n(a)} तैयार है। फ़ीस ${n(fee)}।`,
    supplier: (f, a, fee) => `सप्लायर का बिल लगभग ${n(f.bill)} होगा, पर बैलेंस लगभग ${n(f.avail)}। कमी के लिए ${n(a)} तैयार है। फ़ीस ${n(fee)}।`,
    restock: (f, a, fee) => `${f.event}: आपकी बिक्री लगभग ${f.lift}% बढ़ती है। पहले से माल लेने के लिए ${n(a)} तैयार है। फ़ीस ${n(fee)}।`,
    grow: (f, a) => `पहला खाता चुकाने पर दुकान बढ़ाने के लिए ${n(a)} खुलेगा।`,
  },
  mr: {
    cushion: (f, a, fee) => `विक्री अपेक्षेपेक्षा ${f.drop}% कमी आहे. पगार आणि सप्लायरसाठी ${n(a)} तयार आहेत. शुल्क ${n(fee)}.`,
    supplier: (f, a, fee) => `सप्लायरचे बिल सुमारे ${n(f.bill)} असेल, पण शिल्लक सुमारे ${n(f.avail)}. फरकासाठी ${n(a)} तयार आहेत. शुल्क ${n(fee)}.`,
    restock: (f, a, fee) => `${f.event}: तुमची विक्री सुमारे ${f.lift}% वाढते. आधीच माल घेण्यासाठी ${n(a)} तयार आहेत. शुल्क ${n(fee)}.`,
    grow: (f, a) => `पहिले खाते फेडल्यावर दुकान वाढवण्यासाठी ${n(a)} मिळू शकतील.`,
  },
  kn: {
    cushion: (f, a, fee) => `ಮಾರಾಟ ನಿರೀಕ್ಷೆಗಿಂತ ${f.drop}% ಕಡಿಮೆ ಇದೆ. ಸಂಬಳ ಮತ್ತು ಸರಬರಾಜುದಾರರಿಗೆ ${n(a)} ಸಿದ್ಧ. ಶುಲ್ಕ ${n(fee)}.`,
    supplier: (f, a, fee) => `ಸರಬರಾಜುದಾರರ ಬಿಲ್ ಸುಮಾರು ${n(f.bill)}, ಆದರೆ ಬ್ಯಾಲೆನ್ಸ್ ಸುಮಾರು ${n(f.avail)}. ಕೊರತೆಗೆ ${n(a)} ಸಿದ್ಧ. ಶುಲ್ಕ ${n(fee)}.`,
    restock: (f, a, fee) => `${f.event}: ನಿಮ್ಮ ಮಾರಾಟ ಸುಮಾರು ${f.lift}% ಹೆಚ್ಚುತ್ತದೆ. ಮೊದಲೇ ಸ್ಟಾಕ್ ಕೊಳ್ಳಲು ${n(a)} ಸಿದ್ಧ. ಶುಲ್ಕ ${n(fee)}.`,
    grow: (f, a) => `ಮೊದಲ ಖಾತೆ ತೀರಿಸಿದ ನಂತರ ಅಂಗಡಿ ಬೆಳೆಸಲು ${n(a)} ಲಭ್ಯ.`,
  },
};
export const explain = (lang, o, amount, fee) => (T[lang] || T.en)[o.kind](o.facts, amount, fee);
