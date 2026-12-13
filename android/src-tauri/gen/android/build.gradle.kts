buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:9.3.1")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
    }
}

subprojects {
    // Tauri の依存は Cargo のキャッシュから読み込む。並行ビルドの中間ファイルがそこで競合しないようにする。
    if (!projectDir.toPath().startsWith(rootDir.toPath())) {
        val projectPath = path.removePrefix(":").replace(':', '/')
        layout.buildDirectory.set(rootProject.layout.buildDirectory.dir("external/$projectPath"))
    }
}

tasks.register("clean").configure {
    delete("build")
}
