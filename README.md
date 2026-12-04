# AcouChat
## Acoustic-Based Text Communication System
### Comprehensive Technical Documentation

---

## Abstract
AcouChat is an experimental, research-oriented communication system that enables text transmission through acoustic signals instead of conventional digital networks. By encoding textual data into sound waves and decoding them back into text, the system demonstrates an alternative communication paradigm suitable for constrained, offline, or infrastructure-restricted environments. This document provides a complete technical, architectural, and academic description of the project.

---

## 1. Introduction
Traditional communication systems rely heavily on radio-frequency-based technologies such as Wi-Fi, cellular networks, and Bluetooth. While efficient, these systems may be unavailable or intentionally restricted in certain environments such as secure facilities, disaster zones, or isolated locations.

AcouChat investigates the feasibility of **audio-based data communication**, using sound as the transmission medium. The project is designed primarily for academic, laboratory, and educational purposes, focusing on signal processing concepts and alternative data transmission techniques.

---

## 2. Objectives
The main objectives of AcouChat are:

- To design a functional text communication system without network infrastructure
- To explore audio signals as a data transmission medium
- To demonstrate basic encoding and decoding techniques
- To provide a modular platform for experimentation and further research
- To serve as a university-level laboratory or research project

---

## 3. Scope of the Project
This project focuses on short-range, low-bandwidth communication using standard consumer hardware (microphones and speakers). It does not aim to replace traditional communication systems but rather to complement academic research and experimentation.

Out of scope:
- High-speed data transmission
- Long-range communication
- Military-grade encryption
- Commercial deployment

---

## 4. System Overview
AcouChat operates entirely within a web browser environment and uses the Web Audio API for audio processing. The system consists of two primary processes:

1. **Transmission Process**
2. **Reception Process**

---

## 5. System Architecture

### 5.1 High-Level Architecture
```
User Input (Text)
        ↓
Text Encoder
        ↓
Audio Signal Generator
        ↓
Speaker Output
        ↓
Air (Acoustic Channel)
        ↓
Microphone Input
        ↓
Audio Signal Analyzer
        ↓
Text Decoder
        ↓
User Output (Text)
```

### 5.2 Component Description

#### 5.2.1 Text Encoder
- Converts characters into numerical representations
- Maps characters to predefined frequencies or waveforms

#### 5.2.2 Audio Signal Generator
- Uses oscillators to generate sound waves
- Controls frequency, duration, and amplitude

#### 5.2.3 Transmission Medium
- Acoustic channel (air)
- Subject to noise, echo, and attenuation

#### 5.2.4 Audio Signal Analyzer
- Captures sound using microphone
- Applies frequency analysis (e.g., FFT)

#### 5.2.5 Text Decoder
- Matches detected frequencies to characters
- Reconstructs original text message

---

## 6. Data Encoding Methodology
AcouChat uses binary frequency-shift keying (BFSK):

- **MARK (1):** 2200 Hz, **SPACE (0):** 1200 Hz, phase-continuous
- **Pilot tone:** 1700 Hz for 0.8 s before every transmission, used to detect a signal and lock the bit clock
- **Bit duration:** 80 ms (12.5 bit/s). Files from the first version (150 ms bits) can still be decoded.
- **Packet:** `SYNC(0xAB) · TYPE · LENGTH(16 bit) · PAYLOAD · CRC-16/CCITT · END(0xFE)`

---

## 7. Decoding Strategy
Raw microphone samples are captured with an AudioWorklet, with the browser's echo cancellation, noise suppression and automatic gain turned off, because these destroy steady tones. The signal is band-limited to 900–2600 Hz. Goertzel filters then measure the share of energy at each frequency, so detection does not depend on volume. The end of the pilot tone fixes the bit clock with about 4 ms precision. After that, every bit is sampled at fixed sample offsets (skipping the first 20% of each bit to reject room echo), so timing never drifts. The same decoder is used for live links and WAV files.

The live protocol is half-duplex and includes:
- **Handshake:** ephemeral ECDH P-256 keys (compressed to 33 bytes), HKDF-SHA-256, AES-256-GCM session key, and a 6-digit safety code that both users can compare
- **Delivery confirmation:** every message is acknowledged. Unconfirmed messages are resent automatically, and duplicates are suppressed.
- **Collision avoidance:** a device waits while another transmission is on the air
- **Disconnect notice:** the other side is told when a call ends

---

## 8. Technology Stack

### 8.1 Software
- Language: TypeScript
- Runtime: Web Browser
- APIs: Web Audio API
- Build Tool: Vite
- Package Manager: npm

### 8.2 Hardware
- Speaker or headphones
- Microphone (built-in or external)

---

## 9. Installation and Deployment

### 9.1 Prerequisites
- Node.js v14 or newer
- npm
- Modern browser with audio permissions

### 9.2 Installation Steps
```bash
git clone https://github.com/TXMAZ2010/AcouChat.git
cd AcouChat
npm install
npm run dev
```

---

## 10. Usage Instructions
1. Launch the application in a browser
2. Grant microphone access
3. Enter a text message
4. Initiate transmission
5. On receiving device, activate listening mode
6. View decoded text output

---

## 11. Performance Considerations
- Communication speed is low
- Accuracy depends on environmental conditions
- Works best in quiet environments
- Short messages yield better reliability

---

## 12. Limitations
- Low data rate (about 12.5 bit/s), so connecting takes around a minute and short messages are best
- Susceptible to loud ambient noise (errors are detected by CRC and fixed by retransmission, not corrected)
- Short communication distance (best within about 1–2 m at high volume)

---

## 13. Security Considerations
- Live chats are end-to-end encrypted with a fresh key per call (forward secrecy). Compare the safety code shown on both devices to rule out a man-in-the-middle.
- WAV files with a password use PBKDF2-SHA-256 (310,000 iterations) and AES-256-GCM. **Files without a password are only obfuscated:** anyone with AcouChat can read them.
- Audio signals are audible, so others can tell that a transmission is taking place, even though they cannot read it.
- Nothing is stored. Only the language and theme preferences are kept in the browser.

---

## 14. Testing and Validation
Testing was performed under controlled indoor conditions using standard laptop microphones and speakers. Accuracy decreases significantly in noisy environments.

---

## 15. Educational and Research Value
This project is suitable for:
- Signal processing courses
- Communication systems labs
- Experimental computer science projects
- Undergraduate or early postgraduate research

---

## 16. Future Improvements
- Forward error correction
- Adaptive frequency selection and bit rate
- Support for binary data

---

## 17. Ethical Considerations
The project is intended strictly for educational and experimental use. Misuse for unauthorized communication is discouraged.

---

## 18. License
This project is licensed under the MIT License.

---

## 19. Author
**Taymaz**  
GitHub: https://github.com/TXMAZ2010

---

## 20. Conclusion
AcouChat demonstrates the feasibility of acoustic-based text communication using widely available hardware and web technologies. While limited in performance, it provides significant educational value and a foundation for further research in alternative communication systems.
