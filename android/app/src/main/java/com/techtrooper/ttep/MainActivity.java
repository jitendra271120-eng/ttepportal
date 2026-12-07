package com.techtrooper.ttep;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TtepPushSetup.class);
        super.onCreate(savedInstanceState);
    }
}
