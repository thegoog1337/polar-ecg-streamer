# Polar H9/H10 Heart Rate Monitor

DISCLAIMER!!
No medical advice given in this project.

A fully Vibe-Coded (Claude Sonnet) Python application for real-time heart rate monitoring, HRV analysis, and ECG streaming from Polar H9 and H10 sensors via Bluetooth Low Energy.

![Polar Monitor Screenshot](polar-ecg-streamer.png)

## Features

### Universal Features (H9 & H10)
- **Real-time Heart Rate Monitoring** with dynamic visualization
- **HRV Analysis** including:
  - RMSSD (Root Mean Square of Successive Differences)
  - SDNN (Standard Deviation of NN intervals)
  - Average RR Intervals
- **RR Interval Visualization** for detailed heart rate variability analysis
- **Live Statistics** with current, average, min/max heart rate
- **PDF Export** of all plots and statistics with timestamp

### H10 Exclusive Features
- **ECG Streaming** at 130 Hz sampling rate
- **Real-time ECG Visualization** (~10 seconds window)
- **Raw ECG Data** in microvolts (µV)

## Requirements

- Python 3.7+
- Polar H9 or H10 heart rate sensor
- Bluetooth Low Energy adapter

## Installation
```bash
pip install bleak PyQt5 matplotlib
```

## Usage
```bash
python polar_ecg_streamer.py
```

### Quick Start

1. **Scan** for devices - Click "Scan" to discover nearby Polar sensors
2. **Connect** - Select your device and click "Connect"
3. **Monitor** - Heart rate and HRV data streams automatically
4. **ECG** (H10 only) - Click "Start ECG" for electrocardiogram streaming
5. **Export** - Click "Export PDF" to save all data and plots

## Sensor Detection

The application automatically detects your sensor type:
- **H10**: Green indicator "ECG capable ✓" with ECG streaming available
- **H9**: Blue indicator "HR/HRV only" for heart rate and HRV monitoring

## HRV Metrics Interpretation

### RMSSD (Root Mean Square of Successive Differences)
- **<20 ms**: Poor - High stress or low recovery
- **20-50 ms**: Average - Moderate stress levels
- **>50 ms**: Good - Good recovery
- **>70 ms**: Excellent - Optimal cardiovascular response

### SDNN (Standard Deviation of NN intervals)
- **<50 ms**: Low - Reduced variability
- **50-100 ms**: Normal - Healthy range
- **>100 ms**: High - Excellent cardiovascular fitness

### Typical Values for Athletes
- **Resting HR**: 40-60 BPM (trained endurance athletes: 28-45 BPM)
- **RMSSD**: 60-120 ms
- **SDNN**: 100-200 ms

## Connection Speed Optimizations

- Fast scanning (5 seconds)
- Quick connection with retry mechanism
- Automatic service detection
- Reduced timeouts for faster workflow

## PDF Export Format (didnt bother a lot with it so very unsexy export)

Exported PDFs include:
1. **Summary Page** - Device info, timestamp, all statistics
2. **Heart Rate Plot** - Complete HR history
3. **RR Intervals Plot** - HRV visualization
4. **ECG Plot** (H10 only) - Raw electrocardiogram data

## Technical Details

### Bluetooth Services
- **Heart Rate Service**: `180D` (Standard BLE HR)
- **PMD Service** (H10): `FB005C80-02E7-F387-1CAD-8ACD2D8DF0C8`

### Sampling Rates
- **Heart Rate**: Event-based (every heartbeat)
- **RR Intervals**: Event-based with each HR update
- **ECG** (H10): 130 Hz continuous

### Data Format
- **Heart Rate**: Beats per minute (BPM)
- **RR Intervals**: Milliseconds (ms)
- **ECG**: Microvolts (µV)

## Use Cases

### Sports & Training
- Monitor training intensity
- Track recovery between intervals
- Analyze cardiovascular fitness trends
- Morning HRV measurements for training readiness

### Health & Wellness
- Stress level monitoring
- Sleep quality assessment (with overnight recording)
- Cardiovascular health tracking
- Breathing exercises feedback

### Research & Development
- HRV research studies
- ECG signal processing development
- Biofeedback applications
- Physiological stress testing

## Troubleshooting

### Device Not Found
- Ensure sensor is worn correctly (chest strap moistened)
- Check battery level
- Remove sensor from other paired devices
- Restart Bluetooth adapter

### Connection Failed
- Move closer to computer
- Unpair device from system Bluetooth settings
- Restart the application
- Replace sensor battery if low

### No ECG Data (H10)
- Ensure sensor is H10 model (not H9)
- Check that chest strap electrodes are in good contact
- Moisten the electrodes with water
- Click "Start ECG" button after connection

## Known Limitations

- ECG streaming only available on Polar H10
- Browser storage APIs (localStorage) not supported in artifacts
- Single Bluetooth connection at a time
- Maximum 1300 ECG samples displayed (~10 seconds)

## Credits

- Built with [Bleak](https://github.com/hbldh/bleak) for Bluetooth Low Energy
- UI powered by [PyQt5](https://www.riverbankcomputing.com/software/pyqt/)
- Plotting with [Matplotlib](https://matplotlib.org/)

## License

This project is provided as-is for personal and educational use.

## Disclaimer

This tool is not a medical device and should not be used for medical diagnosis. Always consult healthcare professionals for medical advice.