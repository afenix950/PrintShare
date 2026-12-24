/*
 * Network print server: Arduino Uno + ENC28J60 -> parallel (LPT / Centronics) printer
 * Protocol: RAW / AppSocket / JetDirect, TCP port 9100
 *
 * Library: UIPEthernet (install from Arduino Library Manager)
 *   Recommended: in UIPEthernet/src/utility/uipethernet-conf.h set
 *     #define UIP_CONF_UDP             0   // static IP only, saves ~5 KB flash
 *     #define UIP_CONF_MAX_CONNECTIONS 2
 *
 * ENC28J60 : CS->D10  SI->D11  SO->D12  SCK->D13  GND->GND
 *            VCC 3.3V from a SEPARATE regulator (Uno 3.3V pin is too weak) or 5V-input module
 *
 * LPT DB-25 (female, host side):
 *   pins 2..9  D0..D7   -> D2..D9
 *   pin 1      nSTROBE  -> A0
 *   pin 11     BUSY     -> A1
 *   pin 10     nACK     -> A2
 *   pin 16     nINIT    -> A3
 *   pin 12     PE       -> A4
 *   pin 15     nERROR   -> A5
 *   pin 17     nSELIN   -> GND
 *   pins 18-25 GND      -> GND
 *
 * PC side: add printer via "Standard TCP/IP port", RAW, port 9100, SNMP status DISABLED.
 */

#include <UIPEthernet.h>
#include <avr/wdt.h>

// ---------------- Network settings ----------------
uint8_t   MAC[6] = {0x02, 0x50, 0x52, 0x4E, 0x54, 0x01};  // locally administered, unique in your LAN
IPAddress LOCAL_IP(192, 168, 1, 200);
IPAddress DNS_IP  (192, 168, 1, 1);
IPAddress GATEWAY (192, 168, 1, 1);
IPAddress SUBNET  (255, 255, 255, 0);

const uint16_t PRINT_PORT      = 9100;
const uint32_t IDLE_TIMEOUT_MS = 60000UL;    // close job if no data for 60 s
const uint32_t BUSY_TIMEOUT_MS = 300000UL;   // abort job if printer busy/offline > 5 min

// ---------------- LPT control lines (all on PORTC) ----------------
// A0=PC0 nSTROBE(out)  A1=PC1 BUSY(in)  A2=PC2 nACK(in)
// A3=PC3 nINIT(out)    A4=PC4 PE(in)    A5=PC5 nERROR(in)
#define STROBE_BIT 0
#define BUSY_BIT   1
#define ACK_BIT    2
#define INIT_BIT   3
#define PE_BIT     4
#define ERROR_BIT  5

#define STROBE_LOW()   (PORTC &= ~_BV(STROBE_BIT))
#define STROBE_HIGH()  (PORTC |=  _BV(STROBE_BIT))
#define IS_BUSY()      (PINC & _BV(BUSY_BIT))
#define IS_ACK_LOW()   (!(PINC & _BV(ACK_BIT)))
#define IS_PAPER_OUT() (PINC & _BV(PE_BIT))
#define IS_ERROR()     (!(PINC & _BV(ERROR_BIT)))

EthernetServer server(PRINT_PORT);
uint32_t jobCounter = 0;

// ---------------- Diagnostics ----------------
void printStatus() {
  Serial.print(F("[LPT] busy="));
  Serial.print(IS_BUSY() ? 1 : 0);
  Serial.print(F(" paperOut="));
  Serial.print(IS_PAPER_OUT() ? 1 : 0);
  Serial.print(F(" error="));
  Serial.println(IS_ERROR() ? 1 : 0);
}

// ---------------- LPT low level ----------------
// D0..D5 -> PD2..PD7 (Arduino D2..D7), D6..D7 -> PB0..PB1 (Arduino D8..D9)
// RX/TX (PD0/PD1) and SPI pins (PB2..PB5) are left untouched.
static inline void lptPutData(uint8_t b) {
  uint8_t sreg = SREG;
  cli();
  PORTD = (PORTD & 0x03) | (uint8_t)(b << 2);
  PORTB = (PORTB & 0xFC) | (uint8_t)(b >> 6);
  SREG = sreg;
}

void lptInit() {
  DDRD |= 0xFC;                     // D2..D7 outputs
  DDRB |= 0x03;                     // D8..D9 outputs
  lptPutData(0);

  DDRC  |=  _BV(STROBE_BIT) | _BV(INIT_BIT);
  DDRC  &= ~(_BV(BUSY_BIT) | _BV(ACK_BIT) | _BV(PE_BIT) | _BV(ERROR_BIT));
  PORTC |=  _BV(BUSY_BIT) | _BV(ACK_BIT) | _BV(PE_BIT) | _BV(ERROR_BIT);  // pull-ups: unplugged printer reads as BUSY
  STROBE_HIGH();

  // Printer reset: nINIT low >= 50 us
  PORTC &= ~_BV(INIT_BIT);
  delayMicroseconds(100);
  PORTC |= _BV(INIT_BIT);
  delay(100);
}

// Wait until printer releases BUSY; keeps TCP stack serviced while waiting.
bool lptWaitReady() {
  if (!IS_BUSY()) return true;
  uint32_t t0 = millis();
  uint32_t lastLog = t0;
  while (IS_BUSY()) {
    wdt_reset();
    Ethernet.maintain();
    uint32_t now = millis();
    if (now - lastLog > 5000UL) {
      lastLog = now;
      printStatus();
    }
    if (now - t0 > BUSY_TIMEOUT_MS) return false;
  }
  return true;
}

bool lptWrite(uint8_t b) {
  if (!lptWaitReady()) return false;
  lptPutData(b);
  delayMicroseconds(1);             // data setup >= 0.5 us
  STROBE_LOW();
  delayMicroseconds(2);             // strobe width 0.5..500 us
  STROBE_HIGH();
  // Let the printer latch the byte: wait for BUSY rise or nACK pulse (short timeout)
  for (uint8_t i = 0; i < 30 && !IS_BUSY() && !IS_ACK_LOW(); i++) {
    delayMicroseconds(1);
  }
  return true;
}

// ---------------- Print job ----------------
void handleJob(EthernetClient &client) {
  uint8_t  buf[64];
  uint32_t total    = 0;
  uint32_t started  = millis();
  uint32_t lastData = started;
  bool     ok       = true;

  jobCounter++;
  Serial.print(F("[JOB "));
  Serial.print(jobCounter);
  Serial.println(F("] start"));

  while (ok && (client.connected() || client.available())) {
    wdt_reset();
    int avail = client.available();
    if (avail > 0) {
      if (avail > (int)sizeof(buf)) avail = sizeof(buf);
      int n = client.read(buf, avail);
      for (int i = 0; i < n; i++) {
        if (!lptWrite(buf[i])) {
          Serial.println(F("  printer not ready too long, job aborted"));
          ok = false;
          break;
        }
      }
      if (n > 0) {
        total += n;
        lastData = millis();
      }
    } else {
      Ethernet.maintain();
      if (millis() - lastData > IDLE_TIMEOUT_MS) {
        Serial.println(F("  idle timeout"));
        break;
      }
    }
  }

  client.stop();

  uint32_t ms = millis() - started;
  Serial.print(F("[JOB "));
  Serial.print(jobCounter);
  Serial.print(F("] done: "));
  Serial.print(total);
  Serial.print(F(" bytes, "));
  Serial.print(ms);
  Serial.print(F(" ms"));
  if (ms > 0) {
    Serial.print(F(", "));
    Serial.print((total * 1000UL / ms) / 1024UL);
    Serial.print(F(" KB/s"));
  }
  Serial.println();
}

// ---------------- Arduino ----------------
void setup() {
  MCUSR = 0;
  wdt_disable();

  Serial.begin(115200);
  lptInit();

  Ethernet.begin(MAC, LOCAL_IP, DNS_IP, GATEWAY, SUBNET);
  server.begin();

  Serial.print(F("Print server ready: "));
  Serial.print(Ethernet.localIP());
  Serial.print(':');
  Serial.println(PRINT_PORT);
  printStatus();

  wdt_enable(WDTO_8S);              // auto-reboot if ENC28J60/stack hangs
}

void loop() {
  wdt_reset();
  Ethernet.maintain();

  EthernetClient client = server.available();
  if (client) {
    handleJob(client);
  }
}
