# Kiln simulator: paho-mqtt's Client for Snapmaker's [mqtt] (extras/mqtt.py)
# in the page. There is no broker: the client connects at once (on_connect
# called with success on the first loop_start()/connect()), keeps what it
# subscribes, and publishes to nobody. Enough for klippy to start and run.
#
# This file may be distributed under the terms of the GNU GPLv3 license.

MQTTv31, MQTTv311, MQTTv5 = 3, 4, 5
MQTT_ERR_SUCCESS = 0


class ReasonCodes(int):
    def getName(self):
        return "Success"


class Properties:
    def __init__(self, *args, **kwargs):
        pass


class MQTTMessage:
    def __init__(self, topic=b"", payload=b""):
        self.topic, self.payload, self.qos, self.retain = topic, payload, 0, False


class MQTTMessageInfo:
    def __init__(self, mid):
        self.mid, self.rc = mid, MQTT_ERR_SUCCESS

    def is_published(self):
        return True

    def wait_for_publish(self, timeout=None):
        pass


def connack_string(rc):
    return "Connection Accepted." if not rc else "Connection Refused (sim)."


def error_string(rc):
    return "No error." if not rc else "Error (sim)."


class Client:
    def __init__(self, client_id="", clean_session=None, userdata=None,
                 protocol=MQTTv311, transport="tcp", **kwargs):
        self._userdata, self._connected, self._mid = userdata, False, 0
        self.subscriptions = []
        self.on_connect = self.on_message = self.on_disconnect = None
        self.on_publish = self.on_subscribe = self.on_unsubscribe = None

    def _next(self):
        self._mid += 1
        return self._mid

    def reconnect_delay_set(self, min_delay=1, max_delay=120):
        pass

    def username_pw_set(self, *args, **kwargs):
        pass

    def loop_start(self):
        return MQTT_ERR_SUCCESS

    def loop_stop(self, force=False):
        return MQTT_ERR_SUCCESS

    def connect(self, host, port=1883, keepalive=60, *args, **kwargs):
        self._connected = True
        if self.on_connect:
            try:
                self.on_connect(self, self._userdata, {}, ReasonCodes(0), None)
            except TypeError:
                self.on_connect(self, self._userdata, {}, 0)
        return MQTT_ERR_SUCCESS

    connect_async = connect

    def disconnect(self, *args, **kwargs):
        was, self._connected = self._connected, False
        if was and self.on_disconnect:
            try:
                self.on_disconnect(self, self._userdata, ReasonCodes(0), None)
            except TypeError:
                self.on_disconnect(self, self._userdata, 0)
        return MQTT_ERR_SUCCESS

    def is_connected(self):
        return self._connected

    def subscribe(self, topic, qos=0, *args, **kwargs):
        self.subscriptions.append(topic)
        return MQTT_ERR_SUCCESS, self._next()

    def unsubscribe(self, topic, *args, **kwargs):
        return MQTT_ERR_SUCCESS, self._next()

    def publish(self, topic, payload=None, qos=0, retain=False, *args, **kwargs):
        return MQTTMessageInfo(self._next())
