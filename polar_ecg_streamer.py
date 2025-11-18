"""
Polar H9/H10 Heart Rate & ECG Monitor with GUI
Real-time visualization of heart rate, RR intervals, and ECG (H10 only).
"""

import asyncio
import struct
import sys
from collections import deque
from datetime import datetime
from bleak import BleakScanner, BleakClient
from PyQt5.QtWidgets import (QApplication, QMainWindow, QWidget, QVBoxLayout, 
                             QHBoxLayout, QPushButton, QComboBox, QLabel, 
                             QStatusBar, QGridLayout, QGroupBox, QFileDialog)
from PyQt5.QtCore import QTimer, pyqtSignal, QObject
from matplotlib.backends.backend_qt5agg import FigureCanvasQTAgg
from matplotlib.backends.backend_pdf import PdfPages
from matplotlib.figure import Figure
import matplotlib.pyplot as plt

# Standard Heart Rate Service
HR_SERVICE = "0000180d-0000-1000-8000-00805f9b34fb"
HR_MEASUREMENT = "00002a37-0000-1000-8000-00805f9b34fb"

# Polar PMD Service (H10 only)
PMD_SERVICE = "fb005c80-02e7-f387-1cad-8acd2d8df0c8"
PMD_CONTROL = "fb005c81-02e7-f387-1cad-8acd2d8df0c8"
PMD_DATA = "fb005c82-02e7-f387-1cad-8acd2d8df0c8"

ECG_MEASUREMENT_TYPE = 0x00


class HRCanvas(FigureCanvasQTAgg):
    """Matplotlib canvas for heart rate plotting."""
    
    def __init__(self, parent=None, width=12, height=3.5):
        """Initialize canvas with figure."""
        self.fig = Figure(figsize=(width, height))
        self.ax = self.fig.add_subplot(111)
        super().__init__(self.fig)
        self.setParent(parent)
        
        self.data = deque(maxlen=100)
        self.setup_plot()
        
    def setup_plot(self):
        """Configure plot appearance."""
        self.ax.set_ylim(40, 100)
        self.ax.set_xlim(0, 100)
        self.ax.set_xlabel('Time (samples)')
        self.ax.set_ylabel('Heart Rate (BPM)')
        self.ax.set_title('Heart Rate Monitor')
        self.ax.grid(True, alpha=0.3)
        self.line, = self.ax.plot([], [], 'r-', linewidth=2)
        self.fig.tight_layout()
        
    def update_data(self, value):
        """Add sample and redraw with dynamic scaling."""
        self.data.append(value)
        if len(self.data) > 0:
            data_list = list(self.data)
            self.line.set_data(range(len(data_list)), data_list)
            
            if len(data_list) >= 5:
                min_hr = min(data_list)
                max_hr = max(data_list)
                margin = max(10, (max_hr - min_hr) * 0.2)
                self.ax.set_ylim(min_hr - margin, max_hr + margin)
            
            self.draw()
            
    def clear_data(self):
        """Clear all data."""
        self.data.clear()
        self.line.set_data([], [])
        self.ax.set_ylim(40, 100)
        self.draw()


class RRCanvas(FigureCanvasQTAgg):
    """Matplotlib canvas for RR interval plotting."""
    
    def __init__(self, parent=None, width=12, height=2.5):
        """Initialize canvas with figure."""
        self.fig = Figure(figsize=(width, height))
        self.ax = self.fig.add_subplot(111)
        super().__init__(self.fig)
        self.setParent(parent)
        
        self.data = deque(maxlen=100)
        self.setup_plot()
        
    def setup_plot(self):
        """Configure plot appearance."""
        self.ax.set_ylim(600, 1400)
        self.ax.set_xlim(0, 100)
        self.ax.set_xlabel('RR Intervals')
        self.ax.set_ylabel('Interval (ms)')
        self.ax.set_title('RR Intervals (HRV)')
        self.ax.grid(True, alpha=0.3)
        self.line, = self.ax.plot([], [], 'b-', linewidth=1.5, marker='o', markersize=4)
        self.fig.tight_layout()
        
    def update_data(self, values):
        """Add samples and redraw with dynamic scaling."""
        self.data.extend(values)
        if len(self.data) > 0:
            data_list = list(self.data)
            self.line.set_data(range(len(data_list)), data_list)
            
            if len(data_list) >= 3:
                min_rr = min(data_list)
                max_rr = max(data_list)
                margin = max(50, (max_rr - min_rr) * 0.2)
                self.ax.set_ylim(min_rr - margin, max_rr + margin)
            
            self.ax.set_xlim(0, min(len(data_list) + 5, 100))
            
            self.draw()
            
    def clear_data(self):
        """Clear all data."""
        self.data.clear()
        self.line.set_data([], [])
        self.ax.set_ylim(600, 1400)
        self.ax.set_xlim(0, 100)
        self.draw()


class ECGCanvas(FigureCanvasQTAgg):
    """Matplotlib canvas for ECG plotting."""
    
    def __init__(self, parent=None, width=12, height=3.5):
        """Initialize canvas with figure."""
        self.fig = Figure(figsize=(width, height))
        self.ax = self.fig.add_subplot(111)
        super().__init__(self.fig)
        self.setParent(parent)
        
        self.data = deque(maxlen=1300)
        self.setup_plot()
        
    def setup_plot(self):
        """Configure plot appearance."""
        self.ax.set_ylim(-1000, 1000)
        self.ax.set_xlim(0, 1300)
        self.ax.set_xlabel('Samples (~10s @ 130Hz)')
        self.ax.set_ylabel('ECG (µV)')
        self.ax.set_title('Electrocardiogram (ECG) - Polar H10 [Click "Start ECG" to begin]')
        self.ax.grid(True, alpha=0.3)
        self.line, = self.ax.plot([], [], 'g-', linewidth=0.8)
        self.fig.tight_layout()
        
    def update_data(self, samples):
        """Add samples and redraw with dynamic scaling."""
        self.data.extend(samples)
        if len(self.data) > 0:
            data_list = list(self.data)
            self.line.set_data(range(len(data_list)), data_list)
            
            if len(data_list) >= 100:
                min_ecg = min(data_list)
                max_ecg = max(data_list)
                margin = max(200, (max_ecg - min_ecg) * 0.2)
                self.ax.set_ylim(min_ecg - margin, max_ecg + margin)
            
            self.ax.set_title('Electrocardiogram (ECG) - Polar H10 [Streaming]')
            self.draw()
            
    def clear_data(self):
        """Clear all data."""
        self.data.clear()
        self.line.set_data([], [])
        self.ax.set_ylim(-1000, 1000)
        self.ax.set_title('Electrocardiogram (ECG) - Polar H10 [Click "Start ECG" to begin]')
        self.draw()


class SignalEmitter(QObject):
    """Signal emitter for thread-safe GUI updates."""
    hr_data = pyqtSignal(int)
    rr_data = pyqtSignal(list)
    ecg_data = pyqtSignal(list)
    status_update = pyqtSignal(str)
    devices_found = pyqtSignal(list)
    stats_update = pyqtSignal(dict)
    device_type_update = pyqtSignal(str, bool)


class PolarMonitorGUI(QMainWindow):
    """Main application window."""
    
    def __init__(self):
        """Initialize GUI."""
        super().__init__()
        self.client = None
        self.is_streaming = False
        self.is_ecg_streaming = False
        self.loop = None
        self.signals = SignalEmitter()
        self.device_address = None
        self.device_name = None
        self.is_h10 = False
        self.all_rr_intervals = []
        self.current_stats = {}
        
        self.init_ui()
        self.setup_signals()
        self.setup_async_loop()
        
    def init_ui(self):
        """Create GUI elements."""
        self.setWindowTitle('Polar H9/H10 Monitor')
        self.setGeometry(100, 100, 1300, 950)
        
        central_widget = QWidget()
        self.setCentralWidget(central_widget)
        self.main_layout = QVBoxLayout(central_widget)
        
        # Control panel
        control_layout = QHBoxLayout()
        
        self.device_combo = QComboBox()
        self.device_combo.setMinimumWidth(300)
        control_layout.addWidget(QLabel('Device:'))
        control_layout.addWidget(self.device_combo)
        
        self.scan_btn = QPushButton('Scan')
        self.scan_btn.setMinimumWidth(80)
        self.scan_btn.clicked.connect(self.scan_devices)
        control_layout.addWidget(self.scan_btn)
        
        self.connect_btn = QPushButton('Connect')
        self.connect_btn.setMinimumWidth(100)
        self.connect_btn.clicked.connect(self.connect_device)
        self.connect_btn.setEnabled(False)
        control_layout.addWidget(self.connect_btn)
        
        # Device type indicator
        self.device_type_label = QLabel('Sensor: Not connected')
        self.device_type_label.setStyleSheet('font-size: 14px; font-weight: bold; padding: 5px; border: 2px solid #ccc; border-radius: 3px;')
        control_layout.addWidget(self.device_type_label)
        
        self.ecg_btn = QPushButton('Start ECG')
        self.ecg_btn.setMinimumWidth(100)
        self.ecg_btn.clicked.connect(self.toggle_ecg)
        self.ecg_btn.setEnabled(False)
        self.ecg_btn.setVisible(False)
        self.ecg_btn.setStyleSheet("QPushButton { background-color: #4CAF50; color: white; font-weight: bold; }")
        control_layout.addWidget(self.ecg_btn)
        
        self.export_btn = QPushButton('Export PDF')
        self.export_btn.setMinimumWidth(100)
        self.export_btn.clicked.connect(self.export_to_pdf)
        self.export_btn.setStyleSheet("QPushButton { background-color: #2196F3; color: white; font-weight: bold; }")
        control_layout.addWidget(self.export_btn)
        
        self.clear_btn = QPushButton('Clear Plots')
        self.clear_btn.setMinimumWidth(100)
        self.clear_btn.clicked.connect(self.clear_plots)
        control_layout.addWidget(self.clear_btn)
        
        control_layout.addStretch()
        self.main_layout.addLayout(control_layout)
        
        # Stats display
        stats_layout = QGridLayout()
        
        self.hr_label = QLabel('Heart Rate: -- BPM')
        self.hr_label.setStyleSheet('font-size: 24px; font-weight: bold; color: red;')
        stats_layout.addWidget(self.hr_label, 0, 0)
        
        self.avg_hr_label = QLabel('Avg HR: -- BPM')
        self.avg_hr_label.setStyleSheet('font-size: 16px;')
        stats_layout.addWidget(self.avg_hr_label, 0, 1)
        
        self.hrv_label = QLabel('HRV (RMSSD): -- ms')
        self.hrv_label.setStyleSheet('font-size: 16px; color: blue;')
        stats_layout.addWidget(self.hrv_label, 0, 2)
        
        self.rr_count_label = QLabel('RR Intervals: 0')
        self.rr_count_label.setStyleSheet('font-size: 14px;')
        stats_layout.addWidget(self.rr_count_label, 1, 0)
        
        self.avg_rr_label = QLabel('Avg RR: -- ms')
        self.avg_rr_label.setStyleSheet('font-size: 14px;')
        stats_layout.addWidget(self.avg_rr_label, 1, 1)
        
        self.sdnn_label = QLabel('SDNN: -- ms')
        self.sdnn_label.setStyleSheet('font-size: 14px;')
        stats_layout.addWidget(self.sdnn_label, 1, 2)
        
        self.main_layout.addLayout(stats_layout)
        
        # HR plot
        self.hr_canvas = HRCanvas(self)
        self.main_layout.addWidget(self.hr_canvas)
        
        # RR plot
        self.rr_canvas = RRCanvas(self)
        self.main_layout.addWidget(self.rr_canvas)
        
        # ECG section (H10 only)
        self.ecg_group = QGroupBox("ECG Stream (Polar H10 only)")
        self.ecg_group.setVisible(False)
        ecg_layout = QVBoxLayout()
        self.ecg_canvas = ECGCanvas(self)
        ecg_layout.addWidget(self.ecg_canvas)
        self.ecg_group.setLayout(ecg_layout)
        self.main_layout.addWidget(self.ecg_group)
        
        # Status bar
        self.statusBar = QStatusBar()
        self.setStatusBar(self.statusBar)
        self.statusBar.showMessage('Ready')
        
    def setup_signals(self):
        """Connect signals to slots."""
        self.signals.hr_data.connect(self.hr_canvas.update_data)
        self.signals.rr_data.connect(self.rr_canvas.update_data)
        self.signals.ecg_data.connect(self.ecg_canvas.update_data)
        self.signals.status_update.connect(self.statusBar.showMessage)
        self.signals.devices_found.connect(self.update_device_list)
        self.signals.stats_update.connect(self.update_stats)
        self.signals.device_type_update.connect(self.update_device_type_display)
        
    def setup_async_loop(self):
        """Setup asyncio event loop with Qt integration."""
        self.loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self.loop)
        
        self.timer = QTimer()
        self.timer.timeout.connect(self.process_async_events)
        self.timer.start(10)
        
    def process_async_events(self):
        """Process asyncio events."""
        self.loop.stop()
        self.loop.run_forever()
        
    def scan_devices(self):
        """Scan for Polar devices."""
        self.scan_btn.setEnabled(False)
        self.signals.status_update.emit('Scanning...')
        asyncio.ensure_future(self._scan_devices(), loop=self.loop)
        
    async def _scan_devices(self):
        """Async device scanning."""
        try:
            devices = await BleakScanner.discover(timeout=5.0)
            polar_devices = [(d.name, d.address) for d in devices 
                           if d.name and 'Polar' in d.name]
            self.signals.devices_found.emit(polar_devices)
            
            if polar_devices:
                self.signals.status_update.emit(f'Found {len(polar_devices)} device(s)')
            else:
                self.signals.status_update.emit('No Polar devices found')
        except Exception as e:
            self.signals.status_update.emit(f'Scan error: {str(e)}')
        finally:
            self.scan_btn.setEnabled(True)
            
    def update_device_list(self, devices):
        """Update device combo box."""
        self.device_combo.clear()
        for name, address in devices:
            self.device_combo.addItem(f'{name} ({address})', address)
        self.connect_btn.setEnabled(len(devices) > 0)
        
    def update_device_type_display(self, device_name, has_ecg):
        """Update device type label."""
        if 'H10' in device_name:
            if has_ecg:
                self.device_type_label.setText(f'Sensor: {device_name} (ECG capable ✓)')
                self.device_type_label.setStyleSheet('font-size: 14px; font-weight: bold; padding: 5px; border: 2px solid #4CAF50; border-radius: 3px; background-color: #E8F5E9; color: #2E7D32;')
            else:
                self.device_type_label.setText(f'Sensor: {device_name} (ECG not found)')
                self.device_type_label.setStyleSheet('font-size: 14px; font-weight: bold; padding: 5px; border: 2px solid #FF9800; border-radius: 3px; background-color: #FFF3E0; color: #E65100;')
        elif 'H9' in device_name:
            self.device_type_label.setText(f'Sensor: {device_name} (HR/HRV only)')
            self.device_type_label.setStyleSheet('font-size: 14px; font-weight: bold; padding: 5px; border: 2px solid #2196F3; border-radius: 3px; background-color: #E3F2FD; color: #1565C0;')
        else:
            self.device_type_label.setText(f'Sensor: {device_name}')
            self.device_type_label.setStyleSheet('font-size: 14px; font-weight: bold; padding: 5px; border: 2px solid #9E9E9E; border-radius: 3px;')
        
    def connect_device(self):
        """Connect to selected device."""
        if self.client and self.client.is_connected:
            asyncio.ensure_future(self.disconnect_device(), loop=self.loop)
        else:
            address = self.device_combo.currentData()
            if address:
                self.device_address = address
                self.connect_btn.setEnabled(False)
                asyncio.ensure_future(self._connect_device(address), loop=self.loop)
                
    async def _connect_device(self, address):
        """Async device connection with retry."""
        max_retries = 2
        
        for attempt in range(max_retries):
            try:
                self.signals.status_update.emit(f'Connecting ({attempt + 1}/{max_retries})...')
                
                devices = await BleakScanner.discover(timeout=3.0)
                device = None
                for d in devices:
                    if d.address == address:
                        device = d
                        break
                
                if not device:
                    raise Exception("Device not found")
                
                self.device_name = device.name
                self.is_h10 = 'H10' in self.device_name.upper()
                
                self.client = BleakClient(device, timeout=20.0)
                await self.client.connect()
                
                if self.client.is_connected:
                    await self.client.start_notify(HR_MEASUREMENT, self.hr_data_handler)
                    self.is_streaming = True
                    
                    has_ecg = False
                    
                    if self.is_h10:
                        try:
                            pmd_service = None
                            for service in self.client.services:
                                if service.uuid.lower() == PMD_SERVICE.lower():
                                    pmd_service = service
                                    break
                            
                            if pmd_service:
                                has_control = False
                                has_data = False
                                
                                for char in pmd_service.characteristics:
                                    if char.uuid.lower() == PMD_CONTROL.lower():
                                        has_control = True
                                    if char.uuid.lower() == PMD_DATA.lower():
                                        has_data = True
                                
                                if has_control and has_data:
                                    has_ecg = True
                                    self.ecg_btn.setVisible(True)
                                    self.ecg_btn.setEnabled(True)
                                    self.ecg_group.setVisible(True)
                                    self.signals.status_update.emit('Connected - ECG available!')
                                else:
                                    self.signals.status_update.emit('Connected - PMD incomplete')
                            else:
                                self.signals.status_update.emit('Connected - No PMD service')
                                
                        except Exception as e:
                            self.signals.status_update.emit(f'Connected - Check failed: {e}')
                    else:
                        self.ecg_btn.setVisible(False)
                        self.ecg_group.setVisible(False)
                        self.signals.status_update.emit(f'Connected to {device.name}')
                    
                    self.signals.device_type_update.emit(self.device_name, has_ecg)
                    self.connect_btn.setText('Disconnect')
                    self.connect_btn.setEnabled(True)
                    return
                    
            except Exception as e:
                self.signals.status_update.emit(f'Attempt {attempt + 1} failed: {str(e)}')
                if self.client:
                    try:
                        await self.client.disconnect()
                    except:
                        pass
                    self.client = None
                
                if attempt < max_retries - 1:
                    await asyncio.sleep(1)
                    
        self.signals.status_update.emit('Connection failed')
        self.client = None
        self.connect_btn.setEnabled(True)
            
    async def disconnect_device(self):
        """Disconnect from device."""
        if self.client:
            try:
                if self.is_ecg_streaming:
                    await self.stop_ecg_stream()
                if self.is_streaming:
                    await self.client.stop_notify(HR_MEASUREMENT)
                    self.is_streaming = False
                await self.client.disconnect()
            except:
                pass
            self.client = None
            
        self.connect_btn.setText('Connect')
        self.ecg_btn.setVisible(False)
        self.ecg_btn.setEnabled(False)
        self.ecg_group.setVisible(False)
        self.device_type_label.setText('Sensor: Not connected')
        self.device_type_label.setStyleSheet('font-size: 14px; font-weight: bold; padding: 5px; border: 2px solid #ccc; border-radius: 3px;')
        self.signals.status_update.emit('Disconnected')
        
    def toggle_ecg(self):
        """Toggle ECG streaming."""
        if self.is_ecg_streaming:
            asyncio.ensure_future(self.stop_ecg_stream(), loop=self.loop)
        else:
            asyncio.ensure_future(self.start_ecg_stream(), loop=self.loop)
            
    async def start_ecg_stream(self):
        """Start ECG data streaming (H10 only)."""
        if not self.client or not self.client.is_connected or not self.is_h10:
            return
            
        try:
            await self.client.start_notify(PMD_DATA, self.ecg_data_handler)
            start_command = bytes([0x02, ECG_MEASUREMENT_TYPE, 0x00, 0x01, 0x82, 0x00, 0x01, 0x01, 0x0E, 0x00])
            await self.client.write_gatt_char(PMD_CONTROL, start_command)
            
            self.is_ecg_streaming = True
            self.ecg_btn.setText('Stop ECG')
            self.ecg_btn.setStyleSheet("QPushButton { background-color: #f44336; color: white; font-weight: bold; }")
            self.signals.status_update.emit('ECG streaming (130 Hz)')
        except Exception as e:
            self.signals.status_update.emit(f'ECG error: {str(e)}')
            
    async def stop_ecg_stream(self):
        """Stop ECG data streaming."""
        if not self.client or not self.client.is_connected:
            return
            
        try:
            stop_command = bytes([0x03, ECG_MEASUREMENT_TYPE])
            await self.client.write_gatt_char(PMD_CONTROL, stop_command)
            await self.client.stop_notify(PMD_DATA)
            
            self.is_ecg_streaming = False
            self.ecg_btn.setText('Start ECG')
            self.ecg_btn.setStyleSheet("QPushButton { background-color: #4CAF50; color: white; font-weight: bold; }")
            self.signals.status_update.emit('ECG stopped')
        except Exception as e:
            self.signals.status_update.emit(f'Stop error: {str(e)}')
        
    def hr_data_handler(self, sender, data: bytearray):
        """Handle incoming heart rate data."""
        hr, rr_intervals = self.parse_hr_data(data)
        
        if hr > 0:
            self.signals.hr_data.emit(hr)
            
            stats = {'hr': hr}
            
            if rr_intervals:
                self.all_rr_intervals.extend(rr_intervals)
                self.signals.rr_data.emit(rr_intervals)
                
                if len(self.all_rr_intervals) > 1:
                    diffs = [abs(self.all_rr_intervals[i] - self.all_rr_intervals[i-1]) 
                            for i in range(1, len(self.all_rr_intervals))]
                    if diffs:
                        rmssd = (sum(d**2 for d in diffs) / len(diffs)) ** 0.5
                        stats['hrv'] = rmssd
                    
                    if len(self.all_rr_intervals) >= 5:
                        mean_rr = sum(self.all_rr_intervals) / len(self.all_rr_intervals)
                        variance = sum((rr - mean_rr)**2 for rr in self.all_rr_intervals) / len(self.all_rr_intervals)
                        sdnn = variance ** 0.5
                        stats['sdnn'] = sdnn
                        stats['avg_rr'] = mean_rr
                
                stats['rr_count'] = len(self.all_rr_intervals)
            
            self.signals.stats_update.emit(stats)
            
    def ecg_data_handler(self, sender, data: bytearray):
        """Handle incoming ECG data."""
        samples = self.parse_ecg_data(data)
        if samples:
            self.signals.ecg_data.emit(samples)
            
    def parse_hr_data(self, data: bytes):
        """Parse heart rate measurement data."""
        flags = data[0]
        hr_format = flags & 0x01
        rr_present = (flags >> 4) & 0x01
        
        if hr_format == 0:
            hr = data[1]
            offset = 2
        else:
            hr = int.from_bytes(data[1:3], byteorder='little')
            offset = 3
            
        rr_intervals = []
        if rr_present and len(data) > offset:
            while offset < len(data) - 1:
                rr = int.from_bytes(data[offset:offset+2], byteorder='little')
                rr_ms = (rr / 1024.0) * 1000.0
                rr_intervals.append(rr_ms)
                offset += 2
                
        return hr, rr_intervals
        
    def parse_ecg_data(self, data: bytes):
        """Parse ECG data from Polar PMD format."""
        if len(data) < 10:
            return []
            
        measurement_type = data[0]
        if measurement_type != ECG_MEASUREMENT_TYPE:
            return []
            
        samples = []
        for i in range(10, len(data), 3):
            if i + 2 < len(data):
                sample = int.from_bytes(data[i:i+3], byteorder='little', signed=True)
                samples.append(sample)
                
        return samples
        
    def update_stats(self, stats):
        """Update statistics labels."""
        self.current_stats = stats
        
        if 'hr' in stats:
            self.hr_label.setText(f'Heart Rate: {stats["hr"]} BPM')
            
            hr_data = list(self.hr_canvas.data)
            if hr_data:
                avg_hr = sum(hr_data) / len(hr_data)
                self.avg_hr_label.setText(f'Avg HR: {avg_hr:.1f} BPM')
        
        if 'hrv' in stats:
            self.hrv_label.setText(f'HRV (RMSSD): {stats["hrv"]:.1f} ms')
        
        if 'sdnn' in stats:
            self.sdnn_label.setText(f'SDNN: {stats["sdnn"]:.1f} ms')
            
        if 'avg_rr' in stats:
            self.avg_rr_label.setText(f'Avg RR: {stats["avg_rr"]:.1f} ms')
            
        if 'rr_count' in stats:
            self.rr_count_label.setText(f'RR Intervals: {stats["rr_count"]}')
    
    def export_to_pdf(self):
        """Export all plots and statistics to PDF."""
        timestamp = datetime.now().strftime('%Y%m%d_%H%M%S')
        default_filename = f'polar_monitor_{timestamp}.pdf'
        
        filename, _ = QFileDialog.getSaveFileName(
            self,
            "Export to PDF",
            default_filename,
            "PDF Files (*.pdf)"
        )
        
        if not filename:
            return
        
        try:
            with PdfPages(filename) as pdf:
                # Page 1: Statistics summary
                fig = plt.figure(figsize=(8.5, 11))
                fig.suptitle('Polar Heart Rate Monitor Report', fontsize=16, fontweight='bold')
                
                ax = fig.add_subplot(111)
                ax.axis('off')
                
                y_pos = 0.9
                line_height = 0.08
                
                # Device info
                device_info = f"Device: {self.device_name if self.device_name else 'Not connected'}"
                ax.text(0.1, y_pos, device_info, fontsize=14, fontweight='bold')
                y_pos -= line_height
                
                timestamp_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
                ax.text(0.1, y_pos, f"Export Time: {timestamp_str}", fontsize=12)
                y_pos -= line_height * 1.5
                
                # Statistics
                ax.text(0.1, y_pos, "Heart Rate Statistics:", fontsize=14, fontweight='bold')
                y_pos -= line_height
                
                hr_data = list(self.hr_canvas.data)
                if hr_data:
                    current_hr = hr_data[-1]
                    avg_hr = sum(hr_data) / len(hr_data)
                    min_hr = min(hr_data)
                    max_hr = max(hr_data)
                    
                    ax.text(0.15, y_pos, f"Current HR: {current_hr} BPM", fontsize=12)
                    y_pos -= line_height * 0.8
                    ax.text(0.15, y_pos, f"Average HR: {avg_hr:.1f} BPM", fontsize=12)
                    y_pos -= line_height * 0.8
                    ax.text(0.15, y_pos, f"Min HR: {min_hr} BPM", fontsize=12)
                    y_pos -= line_height * 0.8
                    ax.text(0.15, y_pos, f"Max HR: {max_hr} BPM", fontsize=12)
                    y_pos -= line_height * 1.5
                
                # HRV Statistics
                ax.text(0.1, y_pos, "HRV Statistics:", fontsize=14, fontweight='bold')
                y_pos -= line_height
                
                if 'hrv' in self.current_stats:
                    ax.text(0.15, y_pos, f"RMSSD: {self.current_stats['hrv']:.1f} ms", fontsize=12)
                    y_pos -= line_height * 0.8
                
                if 'sdnn' in self.current_stats:
                    ax.text(0.15, y_pos, f"SDNN: {self.current_stats['sdnn']:.1f} ms", fontsize=12)
                    y_pos -= line_height * 0.8
                
                if 'avg_rr' in self.current_stats:
                    ax.text(0.15, y_pos, f"Avg RR Interval: {self.current_stats['avg_rr']:.1f} ms", fontsize=12)
                    y_pos -= line_height * 0.8
                
                if 'rr_count' in self.current_stats:
                    ax.text(0.15, y_pos, f"Total RR Intervals: {self.current_stats['rr_count']}", fontsize=12)
                
                pdf.savefig(fig, bbox_inches='tight')
                plt.close(fig)
                
                # Page 2: HR Plot
                fig_hr = plt.figure(figsize=(11, 8.5))
                ax_hr = fig_hr.add_subplot(111)
                
                hr_data = list(self.hr_canvas.data)
                if hr_data:
                    ax_hr.plot(range(len(hr_data)), hr_data, 'r-', linewidth=2)
                    ax_hr.set_xlabel('Time (samples)', fontsize=12)
                    ax_hr.set_ylabel('Heart Rate (BPM)', fontsize=12)
                    ax_hr.set_title('Heart Rate Monitor', fontsize=14, fontweight='bold')
                    ax_hr.grid(True, alpha=0.3)
                
                pdf.savefig(fig_hr, bbox_inches='tight')
                plt.close(fig_hr)
                
                # Page 3: RR Intervals Plot
                fig_rr = plt.figure(figsize=(11, 8.5))
                ax_rr = fig_rr.add_subplot(111)
                
                rr_data = list(self.rr_canvas.data)
                if rr_data:
                    ax_rr.plot(range(len(rr_data)), rr_data, 'b-', linewidth=1.5, marker='o', markersize=4)
                    ax_rr.set_xlabel('RR Intervals', fontsize=12)
                    ax_rr.set_ylabel('Interval (ms)', fontsize=12)
                    ax_rr.set_title('RR Intervals (HRV)', fontsize=14, fontweight='bold')
                    ax_rr.grid(True, alpha=0.3)
                
                pdf.savefig(fig_rr, bbox_inches='tight')
                plt.close(fig_rr)
                
                # Page 4: ECG Plot (if available)
                if self.ecg_group.isVisible():
                    ecg_data = list(self.ecg_canvas.data)
                    if ecg_data:
                        fig_ecg = plt.figure(figsize=(11, 8.5))
                        ax_ecg = fig_ecg.add_subplot(111)
                        
                        ax_ecg.plot(range(len(ecg_data)), ecg_data, 'g-', linewidth=0.8)
                        ax_ecg.set_xlabel('Samples (~10s @ 130Hz)', fontsize=12)
                        ax_ecg.set_ylabel('ECG (µV)', fontsize=12)
                        ax_ecg.set_title('Electrocardiogram (ECG) - Polar H10', fontsize=14, fontweight='bold')
                        ax_ecg.grid(True, alpha=0.3)
                        
                        pdf.savefig(fig_ecg, bbox_inches='tight')
                        plt.close(fig_ecg)
                
                d = pdf.infodict()
                d['Title'] = 'Polar Heart Rate Monitor Report'
                d['Author'] = 'Polar Monitor'
                d['Subject'] = 'Heart Rate and HRV Analysis'
                d['CreationDate'] = datetime.now()
            
            self.signals.status_update.emit(f'Exported to {filename}')
            
        except Exception as e:
            self.signals.status_update.emit(f'Export failed: {str(e)}')
        
    def clear_plots(self):
        """Clear all plots and statistics."""
        self.hr_canvas.clear_data()
        self.rr_canvas.clear_data()
        self.ecg_canvas.clear_data()
        self.all_rr_intervals.clear()
        self.current_stats = {}
        self.hr_label.setText('Heart Rate: -- BPM')
        self.avg_hr_label.setText('Avg HR: -- BPM')
        self.hrv_label.setText('HRV (RMSSD): -- ms')
        self.rr_count_label.setText('RR Intervals: 0')
        self.avg_rr_label.setText('Avg RR: -- ms')
        self.sdnn_label.setText('SDNN: -- ms')
        
    def closeEvent(self, event):
        """Handle window close."""
        if self.client:
            asyncio.ensure_future(self.disconnect_device(), loop=self.loop)
            self.loop.run_until_complete(asyncio.sleep(0.5))
        self.timer.stop()
        event.accept()


def main():
    """Run application."""
    app = QApplication(sys.argv)
    window = PolarMonitorGUI()
    window.show()
    sys.exit(app.exec_())


if __name__ == '__main__':
    main()